import dns from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { YandexDirectClient } from "../client.js";
import { buildPage, fail, MAX_TOOL_LIMIT, ok, okOrPartial, READ_ONLY, WRITE_CREATE } from "./util.js";

/** Yandex accepts ad images up to 10 MB — reject anything larger before encoding. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Hard cap on how long we wait for a remote image before giving up. */
const IMAGE_FETCH_TIMEOUT_MS = 30_000;
/** Redirect hops are followed manually (each one re-validated); more than this is abuse. */
const MAX_REDIRECTS = 5;

export function registerMediaTools(server: McpServer, client: YandexDirectClient): void {
  server.registerTool(
    "get_ad_images",
    {
      title: "Изображения объявлений",
      annotations: READ_ONLY,
      description: "Возвращает список изображений из библиотеки изображений, ключ — хеш изображения. Новые изображения загружает upload_ad_image.",
      inputSchema: {
        hashes: z.array(z.string()).optional().describe("Фильтр по хешам изображений."),
        limit: z.number().int().min(1).max(MAX_TOOL_LIMIT).optional().describe("Максимум объектов на страницу."),
        offset: z.number().int().min(0).optional().describe("Смещение постраничной выдачи."),
      },
    },
    async ({ hashes, limit, offset }) => {
      try {
        const params: Record<string, unknown> = {
          SelectionCriteria: hashes?.length ? { AdImageHashes: hashes } : {},
          FieldNames: ["AdImageHash", "Name", "Type", "Subtype", "Associated"],
        };
        const page = buildPage(limit, offset);
        if (page) params.Page = page;
        const result = await client.call("adimages", "get", params);
        return ok(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_ad_videos",
    {
      title: "Видео объявлений",
      annotations: READ_ONLY,
      description:
        "Проверяет обработку видео по Id из upload_ad_video: NEW, CONVERTING, READY или ERROR. API v501, вне песочницы.",
      inputSchema: {
        ids: z.array(z.union([z.string().min(1), z.number().int().safe()])).min(1).max(10)
          .describe("От 1 до 10 идентификаторов видео. Передавайте строки из AddResults без изменений."),
        limit: z.number().int().min(1).max(MAX_TOOL_LIMIT).optional().describe("Максимум объектов на страницу."),
        offset: z.number().int().min(0).optional().describe("Смещение постраничной выдачи."),
      },
    },
    async ({ ids, limit, offset }) => {
      try {
        const result = await client.call("advideos", "get", {
          SelectionCriteria: { Ids: ids.map(String) },
          FieldNames: ["Id", "Status"],
          Page: buildPage(limit ?? ids.length, offset),
        }, { apiVersion: "v501" });
        return ok(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "upload_ad_video",
    {
      title: "Загрузить видео",
      annotations: WRITE_CREATE,
      description:
        "Директ загрузит видео по публичной HTTPS-ссылке. Возвращает строковый AddResults[].Id: проверьте обработку через get_ad_videos до статуса READY. Креатив не создаёт и объявление не меняет. API v501, вне песочницы.",
      inputSchema: {
        url: z.string().url().describe("Прямая публичная HTTPS-ссылка на видео без авторизации."),
      },
    },
    async ({ url }) => {
      try {
        const target = new URL(url);
        if (target.protocol !== "https:") throw new Error("Для видео нужна публичная HTTPS-ссылка.");
        await publicAddresses(target);
        return okOrPartial(await client.call("advideos", "add", {
          AdVideos: [{ Url: target.href }],
        }, { apiVersion: "v501" }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_creatives",
    {
      title: "Креативы",
      annotations: READ_ONLY,
      description: "Возвращает список креативов (смарт-баннеры, HTML5) из библиотеки креативов.",
      inputSchema: {
        ids: z.array(z.number().int()).optional().describe("Фильтр по id креативов."),
        limit: z.number().int().min(1).max(MAX_TOOL_LIMIT).optional().describe("Максимум объектов на страницу."),
        offset: z.number().int().min(0).optional().describe("Смещение постраничной выдачи."),
      },
    },
    async ({ ids, limit, offset }) => {
      try {
        const params: Record<string, unknown> = {
          SelectionCriteria: ids?.length ? { Ids: ids } : {},
          FieldNames: ["Id", "Type", "Name"],
        };
        const page = buildPage(limit, offset);
        if (page) params.Page = page;
        const result = await client.call("creatives", "get", params);
        return ok(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "upload_ad_image",
    {
      title: "Загрузить изображение",
      annotations: WRITE_CREATE,
      description:
        "Загружает изображение в библиотеку изображений (adimages/add) и возвращает его AdImageHash — этот хеш подставляется в поле AdImageHash текстово-графического объявления. Изображение передаётся публичным URL (сервер сам скачает и закодирует) или в base64 через imageData. Яндекс принимает JPG/PNG/GIF до 10 МБ; текстово-графическому объявлению нужна горизонтальная картинка (минимум 1080×607).",
      inputSchema: {
        name: z.string().min(1).max(255).describe("Название изображения в библиотеке."),
        url: z
          .string()
          .url()
          .optional()
          .describe("Публичный URL изображения; сервер скачает его и закодирует в base64. Нужно передать это поле или imageData."),
        imageData: z
          .string()
          .min(1)
          .optional()
          .describe("Байты изображения в base64 (префикс data:-URL отбрасывается). Нужно передать это поле или url."),
      },
    },
    async ({ name, url, imageData }) => {
      try {
        if (!url && !imageData) {
          return fail(new Error("Нужно передать url или imageData."));
        }
        const data = imageData ? stripDataUrlPrefix(imageData) : await fetchImageBase64(url as string);
        const result = await client.call("adimages", "add", {
          AdImages: [{ Name: name, ImageData: data }],
        });
        return okOrPartial(result);
      } catch (e) {
        return fail(e);
      }
    },
  );
}

/** Drops a `data:<mime>;base64,` prefix so callers can paste a data URL verbatim. */
function stripDataUrlPrefix(data: string): string {
  return data.replace(/^data:[^;,]*;base64,/, "");
}

/** RFC1918/loopback/link-local/CGNAT/"this network" IPv4 — never fetchable via a model-supplied URL. */
function isBlockedV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || // "this network"
    a === 10 || // RFC1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 168) ||
    ip.startsWith("192.0.0.") ||
    ip.startsWith("192.0.2.") ||
    ip.startsWith("192.88.99.") ||
    (a === 198 && (b === 18 || b === 19)) ||
    ip.startsWith("198.51.100.") ||
    ip.startsWith("203.0.113.") ||
    a >= 224
  );
}

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const reservedV6 = new BlockList();
reservedV6.addSubnet("2001::", 23, "ipv6");
reservedV6.addSubnet("2001:db8::", 32, "ipv6");
reservedV6.addSubnet("2002::", 16, "ipv6");
reservedV6.addSubnet("3fff::", 20, "ipv6");

export function isBlockedAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isBlockedV4(ip);
  return isIP(ip) !== 6 || !globalV6.check(ip, "ipv6") || reservedV6.check(ip, "ipv6");
}

async function publicAddresses(target: URL) {
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("URL должен быть http(s).");
  }
  if (target.username || target.password) throw new Error("URL не должен содержать логин или пароль.");
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await dns.lookup(host, { all: true }).catch(() => {
    throw new Error("Не удалось разрешить хост — нужен публичный http(s)-адрес.");
  });
  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new Error("URL указывает на приватный или служебный адрес — допускаются только публичные хосты.");
  }
  return addresses;
}

async function requestImage(target: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const addresses = await publicAddresses(target);
  const transport = target.protocol === "https:" ? https : http;
  // Preserve Host and TLS SNI but connect only to addresses checked for this hop.
  const options: http.RequestOptions = {
    signal,
    agent: false,
    lookup: (_host, opts, done) => {
      if (opts.all) done(null, addresses);
      else done(null, addresses[0].address, addresses[0].family);
    },
  };
  return new Promise<IncomingMessage>((resolve, reject) => {
    transport.get(target, options, resolve).on("error", reject);
  });
}

async function fetchImageBase64(url: string): Promise<string> {
  const signal = AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS);
  let target = new URL(url);
  for (let hop = 0; ; hop++) {
    const res = await requestImage(target, signal);
    try {
      const status = res.statusCode!;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = res.headers.location;
        if (!location || hop >= MAX_REDIRECTS) {
          throw new Error("Не удалось скачать изображение: слишком длинная или некорректная цепочка перенаправлений.");
        }
        const next = new URL(location, target);
        if (target.protocol === "https:" && next.protocol !== "https:") {
          throw new Error("Перенаправление с HTTPS допускается только на HTTPS.");
        }
        target = next;
        continue;
      }
      if (status < 200 || status >= 300) throw new Error(`Не удалось скачать изображение: HTTP ${status}.`);
      const contentType = (res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (contentType && !contentType.startsWith("image/") && contentType !== "application/octet-stream") {
        throw new Error(`url отдал не изображение (Content-Type ${contentType}) — нужен image/*.`);
      }
      const tooLarge = "Изображение больше лимита 10 МБ.";
      if (Number(res.headers["content-length"]) > MAX_IMAGE_BYTES) throw new Error(tooLarge);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) throw new Error(tooLarge);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size).toString("base64");
    } catch (err) {
      if (signal.aborted) throw new Error(`Скачивание изображения превысило таймаут ${IMAGE_FETCH_TIMEOUT_MS} мс`);
      throw err;
    } finally {
      res.destroy();
    }
  }
}
