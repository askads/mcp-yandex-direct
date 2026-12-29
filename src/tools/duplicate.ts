import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { YandexDirectClient } from "../client.js";
import { fail, ok, WRITE_CREATE, V501_ROUTE_NOTE } from "./util.js";

type Id = number | string;
type Row = Record<string, unknown>;
const idSchema = z.union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d*$/)]);
const sourceRow = z.object({
  Id: idSchema, CampaignId: idSchema.optional(), AdGroupId: idSchema.nullish(), State: z.string().optional(),
  Type: z.string().optional(), Subtype: z.string().optional(), Keyword: z.string().optional(),
}).passthrough();
type Source = z.infer<typeof sourceRow>;
const strategySide = z.object({
  BiddingStrategyType: z.string().min(1),
  PlacementTypes: z.object({ DynamicPlaces: z.string().optional(), SearchResults: z.string(), ProductGallery: z.string() }).passthrough().nullish(),
}).passthrough();
const campaignBlock = z.object({
  Settings: z.array(z.object({ Option: z.string(), Value: z.string() })).nullish(),
  BiddingStrategy: z.object({ Search: strategySide, Network: strategySide }),
}).passthrough();
const object = z.record(z.unknown());
const adBlock = z.object({
  AdExtensions: z.array(object).nullish(), AdImages: z.object({ Items: z.array(object) }).nullish(),
  VideoExtensions: z.object({ Items: z.array(object) }).nullish(), Creative: object.nullish(), VideoExtension: object.nullish(),
  Titles: z.array(object).optional(), Texts: z.array(object).optional(), DefaultTexts: z.array(z.string()).optional(),
}).passthrough();
type Entity = "Campaigns" | "AdGroups" | "Ads" | "Keywords" | "AudienceTargets" | "BidModifiers";
type Mapping = Record<string, Id>;
type Item = { sources: Id[]; data: Row };
const AUTO = "---autotargeting";
const campaignFields = ["TimeZone", "EndDate", "Notification", "TimeTargeting", "BlockedIps", "ExcludedSites", "NegativeKeywords"];
const settings = ["Settings", "CounterIds", "PriorityGoals", "AttributionModel", "NegativeKeywordSharedSetIds", "BiddingStrategy", "PackageBiddingStrategy"];
const placements = ["SearchResults", "ProductGallery", "DynamicPlaces"];
const groupFields = ["Name", "RegionIds", "NegativeKeywords", "NegativeKeywordSharedSetIds", "TrackingParams"];
const textFields = ["Title", "Title2", "Text", "Mobile", "Href", "DisplayUrlPath", "AdImageHash", "SitelinkSetId", "BusinessId"];
const responsiveFields = ["Href", "DisplayUrlPath", "SitelinkSetId", "BusinessId", "PriceExtension"];
const unsupportedExtensions = ["Carousel", "ButtonExtension", "TrackingPhoneId", "DutPrefix", "DutSuffix"];
const feedFields = ["FeedFilterConditions", "TitleSources", "TextSources", "ListingFeedFilterConditions", "ListingTitleSources", "ListingTextSources"];
const shoppingFields = ["SitelinkSetId", "BusinessId", "FeedId", "GenerationScopes", "DefaultTexts"];
const keywordFields = ["Keyword", "UserParam1", "UserParam2", "Bid", "ContextBid", "StrategyPriority", "AutotargetingSearchBidIsAuto"];
const adjustments: Record<string, string[]> = {
  MobileAdjustment: ["OperatingSystemType"], TabletAdjustment: ["OperatingSystemType"],
  DesktopAdjustment: [], DesktopOnlyAdjustment: [], VideoAdjustment: [], SmartAdAdjustment: [], AdGroupAdjustment: [],
  DemographicsAdjustment: ["Gender", "Age", "Enabled"], RetargetingAdjustment: ["RetargetingConditionId", "Accessible", "Enabled"],
  RegionalAdjustment: ["RegionId", "Enabled"], SerpLayoutAdjustment: ["SerpLayout", "Enabled"], IncomeGradeAdjustment: ["Grade", "Enabled"],
};

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Копирование остановлено: ${detail}`);
}

function pick(row: Row, fields: string[]): Row {
  const out: Row = {};
  for (const key of fields) if (row[key] != null) out[key] = row[key];
  return out;
}

// get returns nullable members and computed budget fields that add does not accept.
function writable(value: object): Row {
  const out: Row = {};
  const entries: [string, unknown][] = Object.entries(value);
  for (const [k, v] of entries) {
    if (v == null || k === "BudgetType") continue;
    if (k === "ExplorationBudget" && typeof v === "object" && "IsMinimumExplorationBudgetCustom" in v && v.IsMinimumExplorationBudgetCustom === "NO") continue;
    if (Array.isArray(v)) out[k] = v.map((item: unknown) => item && typeof item === "object" ? writable(item) : item);
    else out[k] = typeof v === "object" ? writable(v) : v;
  }
  return out;
}

function campaignData(c: Row, name: string, unified: boolean) {
  const wrapper = unified ? "UnifiedCampaign" : "TextCampaign";
  const raw = object.parse(c[wrapper]);
  check(!raw.PackageBiddingStrategy, "пакетная стратегия");
  const block = campaignBlock.parse(raw);
  const strategy = block.BiddingStrategy;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(new Date());
  check(typeof c.StartDate === "string" && (c.EndDate == null || (typeof c.EndDate === "string" && c.EndDate >= today)), "проверьте даты кампании");
  for (const side of [strategy.Search, strategy.Network]) {
    check(side?.BiddingStrategyType && side.BiddingStrategyType !== "UNKNOWN", "неизвестная стратегия");
    const p = side.PlacementTypes;
    check(!p?.DynamicPlaces || p.DynamicPlaces === p.SearchResults, "DynamicPlaces отличается от SearchResults, при создании Директ их уравняет");
    for (const v of Object.values(side)) {
      if (!v || typeof v !== "object") continue;
      const params = object.parse(v);
      if (params.BudgetType === "CUSTOM_PERIOD_BUDGET" || params.CustomPeriodBudget) {
        const period = object.parse(params.CustomPeriodBudget);
        check(typeof period.StartDate === "string" && period.StartDate >= today && params.WeeklySpendLimit == null, "бюджет на уже начавшийся или неоднозначный период");
      }
      check(params?.Profitability == null, "устаревшая стратегия Profitability");
    }
  }
  const config = pick(block, [...settings, "TrackingParams", "RelevantKeywords"]);
  if (block.Settings) {
    const options = block.Settings.filter((s) => !["SHARED_ACCOUNT_ENABLED", "DAILY_BUDGET_ALLOWED"].includes(s.Option));
    if (options.length) config.Settings = options;
    else delete config.Settings;
  }
  return {
    campaign: writable({
      ...pick(c, campaignFields), ...(!unified && { ClientInfo: c.ClientInfo }),
      Name: name, StartDate: c.StartDate < today ? today : c.StartDate, [wrapper]: config,
    }),
    manualSearch: strategy.Search.BiddingStrategyType === "HIGHEST_POSITION",
    manualNetwork: ["MAXIMUM_COVERAGE", "MANUAL_CPM"].includes(strategy.Network.BiddingStrategyType),
  };
}

function values(rows: Row[] | undefined, key: string): Id[] {
  check(Array.isArray(rows) && rows.length, `пустой список ${key}`);
  return rows.map((row) => {
    const value = row[key];
    check((typeof value === "number" || typeof value === "string") && value && row.Type !== "UNKNOWN", `недоступно поле ${key}`);
    return value;
  });
}

function adData(ad: Source, unified: boolean): Row {
  const why = `объявление ${ad.Id} (${ad.Type}, ${ad.State})`;
  check(ad.State && ["ON", "OFF", "OFF_BY_MONITORING"].includes(ad.State), why);
  let key: string;
  let data: Row;
  if (ad.Type === "RESPONSIVE_AD") {
    key = "ResponsiveAd";
    const a = adBlock.parse(ad.ResponsiveAd);
    check(a && (a.Href || a.BusinessId), why);
    for (const field of unsupportedExtensions) check(!a[field], `${why}: ${field}`);
    data = pick(a, responsiveFields);
    data.Titles = values(a.Titles, "Title");
    data.Texts = values(a.Texts, "Text");
    if (ad.AgeLabel) data.AgeLabel = ad.AgeLabel;
    if (a.AdImages) data.AdImageHashes = values(a.AdImages.Items, "ImageHash");
    if (a.VideoExtensions) data.VideoExtensionIds = values(a.VideoExtensions.Items, "CreativeId");
  } else if (ad.Type === "TEXT_AD" && !unified) {
    key = "TextAd";
    const a = adBlock.parse(ad.TextAd);
    check(a?.Title && a.Text && (a.Href || a.BusinessId) && !a.VCardId && !a.TurboPageId && a.Mobile !== "YES", why);
    data = pick(a, [...textFields, "PriceExtension"]);
    if (a.VideoExtension) data.VideoExtension = { CreativeId: a.VideoExtension.CreativeId };
  } else if (ad.Type === "IMAGE_AD" && ad.Subtype && ["TEXT_IMAGE_AD", "TEXT_AD_BUILDER_AD"].includes(ad.Subtype)) {
    key = ad.Subtype === "TEXT_IMAGE_AD" ? "TextImageAd" : "TextAdBuilderAd";
    const a = adBlock.parse(ad[key]);
    check(a?.Href && !a.TurboPageId && (a.AdImageHash || a.Creative?.CreativeId), why);
    data = pick(a, ["Href", "AdImageHash"]);
    if (a.Creative) data.Creative = { CreativeId: a.Creative.CreativeId };
  } else if (ad.Type === "SHOPPING_AD" && unified) {
    key = "ShoppingAd";
    const a = adBlock.parse(ad.ShoppingAd);
    check(a?.FeedId && a.DefaultTexts?.length, why);
    data = pick(a, shoppingFields);
    for (const field of feedFields) if (a[field]) data[field] = z.object({ Items: z.array(z.unknown()) }).parse(a[field]).Items;
  } else throw new Error(`Не поддерживается ${why}`);
  const extensions = object.parse(ad[key]).AdExtensions;
  if (Array.isArray(extensions) && extensions.length) data.AdExtensionIds = values(extensions, "AdExtensionId");
  return { [key]: writable(data) };
}

// A v501 override is needed for shopping ads; getAll cannot carry it.
async function readAll(client: YandexDirectClient, key: Entity, params: Row, v501 = false): Promise<Source[]> {
  const rows: Source[] = [];
  const seen = new Set<string>();
  let offset = 0;
  for (let page = 0; page < 100; page++) {
    const result = await client.call<Row>(key.toLowerCase(), "get", { ...params, Page: { Limit: 1000, Offset: offset } }, v501 ? { apiVersion: "v501" } : {});
    // Direct returns {} for an empty selection.
    const batch = result[key] ?? (Object.keys(result).length === 0 ? [] : undefined);
    check(Array.isArray(batch) && !result._truncated, `неполная выборка ${key}`);
    for (const raw of batch) {
      const row = sourceRow.parse(raw);
      check(!seen.has(String(row.Id)), `${key}: повторный Id ${row.Id}`);
      seen.add(String(row.Id));
      rows.push(row);
    }
    if (result.LimitedBy == null) return rows;
    check(typeof result.LimitedBy === "number" && Number.isSafeInteger(result.LimitedBy) && result.LimitedBy > offset, `${key}: неверный LimitedBy`);
    offset = result.LimitedBy;
  }
  throw new Error(`Слишком много страниц ${key}, копия не завершена`);
}

function modifierItems(rows: Source[], groups: Set<Id>): Item[] {
  const items = new Map<string, Item>();
  for (const row of rows) {
    const key = Object.keys(adjustments).find((field) => row[field]);
    check(key && (row.Level === "CAMPAIGN" ? row.AdGroupId == null : row.Level === "AD_GROUP" && row.AdGroupId && groups.has(row.AdGroupId)), `корректировка ${row.Id}: ${row.Type}`);
    const { Enabled, Accessible, ...data } = object.parse(row[key]);
    check(data.BidModifier != null && Enabled !== "NO" && Accessible !== "NO", `недоступная или отключённая корректировка ${row.Id}`);
    const id = `${row.AdGroupId ?? "campaign"}:${key}`;
    const item = items.get(id) ?? { sources: [] as Id[], data: pick(row, ["AdGroupId"]) };
    item.sources.push(row.Id);
    if (adjustments[key].includes("Enabled")) {
      const list = item.data[`${key}s`];
      if (Array.isArray(list)) list.push(writable(data));
      else item.data[`${key}s`] = [writable(data)];
    } else {
      check(item.sources.length === 1, `несколько корректировок ${key}`);
      item.data[key] = data;
    }
    items.set(id, item);
  }
  return [...items.values()];
}

async function snapshot(client: YandexDirectClient, campaignId: number, name: string) {
  const campaigns = await readAll(client, "Campaigns", {
    SelectionCriteria: { Ids: [campaignId] }, FieldNames: ["Id", "Type", "StartDate", "ClientInfo", ...campaignFields],
    TextCampaignFieldNames: [...settings, "RelevantKeywords"], UnifiedCampaignFieldNames: [...settings, "TrackingParams"],
    TextCampaignSearchStrategyPlacementTypesFieldNames: placements,
    UnifiedCampaignSearchStrategyPlacementTypesFieldNames: [...placements, "Maps", "SearchOrganizationList"],
  });
  const c = campaigns[0];
  check(campaigns.length === 1 && c.Id === campaignId, `кампания ${campaignId} не найдена`);
  const unified = c.Type === "UNIFIED_CAMPAIGN";
  check(unified || c.Type === "TEXT_CAMPAIGN", `тип кампании ${c.Type}`);
  const config = campaignData(c, name, unified);
  const selection = { CampaignIds: [campaignId] };
  const groups = await readAll(client, "AdGroups", {
    SelectionCriteria: selection, FieldNames: ["Id", "CampaignId", "Type", ...groupFields],
    ...(unified && { UnifiedAdGroupFieldNames: ["OfferRetargeting"] }),
  });
  const groupIds = new Set<Id>();
  const groupItems = groups.map((g) => {
    check(g.CampaignId === campaignId && g.Type === (unified ? "UNIFIED_AD_GROUP" : "TEXT_AD_GROUP") && g.Name && Array.isArray(g.RegionIds) && g.RegionIds.length, `группа ${g.Id}: ${g.Type}`);
    groupIds.add(g.Id);
    return { sources: [g.Id], data: pick(g, [...groupFields, "UnifiedAdGroup"]) };
  });
  const modifiers = await readAll(client, "BidModifiers", {
    SelectionCriteria: { ...selection, Levels: ["CAMPAIGN", "AD_GROUP"] }, FieldNames: ["Id", "Level", "Type", "CampaignId", "AdGroupId"],
    ...Object.fromEntries(Object.entries(adjustments).map(([field, fields]) => [`${field}FieldNames`, ["BidModifier", ...fields]])),
  });
  check(modifiers.every((m) => m.CampaignId === campaignId), "корректировка другой кампании");
  const modifierPlan = modifierItems(modifiers, groupIds);
  const children = async (key: Entity, fields: string[], extra: Row = {}) => {
    const rows = await readAll(client, key, {
      SelectionCriteria: selection, FieldNames: ["Id", "AdGroupId", "CampaignId", "State", ...fields], ...extra,
    }, unified && key === "Ads");
    for (const r of rows) check(r.CampaignId === campaignId && r.AdGroupId && groupIds.has(r.AdGroupId), `${key} ${r.Id}: неизвестная группа`);
    return rows;
  };
  const ads = await children("Ads", ["Type", "Subtype", "AgeLabel"], {
    TextAdFieldNames: [...textFields, "VCardId", "TurboPageId", "VideoExtension", "AdExtensions"],
    TextAdPriceExtensionFieldNames: ["Price", "OldPrice", "PriceQualifier", "PriceCurrency"],
    TextImageAdFieldNames: ["AdImageHash", "Href", "TurboPageId"], TextAdBuilderAdFieldNames: ["Creative", "Href", "TurboPageId"],
    ResponsiveAdFieldNames: [...responsiveFields, ...unsupportedExtensions, "Titles", "Texts", "AdImages", "VideoExtensions", "AdExtensions"],
    ...(unified && { ShoppingAdFieldNames: [...shoppingFields, ...feedFields, "AdExtensions"] }),
  });
  const adItems: Item[] = ads.map((ad) => ({ sources: [ad.Id], data: { AdGroupId: ad.AdGroupId, ...adData(ad, unified) } }));
  const audiences = await children("AudienceTargets", ["RetargetingListId", "InterestId", "ContextBid", "StrategyPriority"]);
  const audienceItems = audiences.map((a) => {
    check(a.RetargetingListId && !a.InterestId && a.State && ["ON", "SUSPENDED"].includes(a.State), `условие аудитории ${a.Id}`);
    return { sources: [a.Id], data: pick(a, ["AdGroupId", "RetargetingListId", config.manualNetwork ? "ContextBid" : "StrategyPriority"]) };
  });
  const keywords = await children("Keywords", keywordFields, {
    AutotargetingSettingsCategoriesFieldNames: ["Exact", "Narrow", "Alternative", "Accessory", "Broader"],
    AutotargetingSettingsBrandOptionsFieldNames: ["WithoutBrands", "WithAdvertiserBrand", "WithCompetitorsBrand"],
  });
  const autos = new Map<Id, { Id: Id; State: string; data: Row }>();
  const keywordItems: Item[] = [];
  for (const k of keywords) {
    check(k.AdGroupId && k.Keyword && k.State && ["ON", "OFF", "SUSPENDED"].includes(k.State), `фраза ${k.Id}`);
    const data = pick(k, ["AdGroupId", ...keywordFields, "AutotargetingSettings"]);
    if (!config.manualSearch || !data.Bid) delete data.Bid;
    if (!config.manualNetwork || !data.ContextBid) delete data.ContextBid;
    if (!config.manualSearch) delete data.AutotargetingSearchBidIsAuto;
    delete data.StrategyPriority; // Deprecated and ignored by Keywords.add.
    if (k.Keyword === AUTO) {
      const targeting = object.parse(data.AutotargetingSettings);
      check(!autos.has(k.AdGroupId) && targeting.Categories && targeting.BrandOptions, `нет однозначных настроек автотаргетинга группы ${k.AdGroupId}`);
      autos.set(k.AdGroupId, { data, Id: k.Id, State: k.State });
    } else {
      delete data.AutotargetingSearchBidIsAuto;
      keywordItems.push({ sources: [k.Id], data });
    }
  }
  return { campaign: config.campaign, unified, groupItems, modifierPlan, adItems, audienceItems, keywordItems, autos, keywords, audiences };
}

export function registerDuplicateTools(server: McpServer, client: YandexDirectClient): void {
  server.registerTool("duplicate_campaign", {
    title: "Скопировать кампанию в черновик", annotations: WRITE_CREATE,
    description: "Создаёт отдельный черновик текстовой кампании или ЕПК в том же кабинете: стратегия, группы, объявления, фразы, автотаргетинг, аудитории, корректировки. Без запуска и модерации. Прошлый старт заменяет сегодняшним (МСК). При ошибке возможна частичная копия — проверить ID, не повторять вслепую. " + V501_ROUTE_NOTE,
    inputSchema: {
      campaignId: z.number().int().positive().safe().describe("Id исходной кампании."),
      name: z.string().trim().min(1).max(255).describe("Название нового черновика."),
    },
  }, async ({ campaignId, name }) => {
    const ids: Record<Entity, Mapping> = { Campaigns: {}, AdGroups: {}, Ads: {}, Keywords: {}, AudienceTargets: {}, BidModifiers: {} };
    const warnings: Row[] = [];
    let stage = "";
    let draft: Id | undefined;
    try {
      const plan = await snapshot(client, campaignId, name);
      async function write(key: Entity | "KeywordBids", items: Item[], method = "add") {
        const allocated = new Set<string>();
        for (let start = 0; start < items.length; start += 1000) {
          const batch = items.slice(start, start + 1000);
          stage = `${key}.${method} (${start + 1}–${start + batch.length})`;
          const params = method === "suspend" ? { SelectionCriteria: { Ids: batch.map((item) => item.data.Id) } } : { [key]: batch.map((item) => item.data) };
          const result = await client.call<Row>(key.toLowerCase(), method, params, key === "Ads" && plan.unified ? { apiVersion: "v501" } : {});
          const outcomes = result[`${method[0].toUpperCase()}${method.slice(1)}Results`];
          check(Array.isArray(outcomes), `нет результатов ${stage}`);
          const failures: Row[] = [];
          for (const [i, item] of batch.entries()) {
            const r = object.safeParse(outcomes[i]).data;
            if (Array.isArray(r?.Warnings) && r.Warnings.length) warnings.push({ stage, source: item.sources, warnings: r.Warnings });
            const created = z.array(idSchema).safeParse(key === "BidModifiers" ? r?.Ids : [key === "KeywordBids" ? r?.KeywordId : r?.Id]).data;
            if ((Array.isArray(r?.Errors) && r.Errors.length) || !created || created.length !== item.sources.length) {
              failures.push({ source: item.sources, error: r?.Errors ?? "нет корректных ID" });
            } else if (method === "add" && key !== "KeywordBids") {
              item.sources.forEach((source, j) => {
                const id = String(created[j]);
                if (allocated.has(id) || id === String(source)) {
                  failures.push({ source, error: `неожиданный ID ${id}` });
                  return;
                }
                allocated.add(id);
                ids[key][source] = created[j];
              });
            } else if (created[0] !== (key === "KeywordBids" ? item.data.KeywordId : item.data.Id)) {
              failures.push({ source: item.sources, error: `неожиданный ID ${created[0]}` });
            }
          }
          if (failures.length) throw new Error(JSON.stringify(failures));
          check(outcomes.length === batch.length, `лишние результаты ${stage}`);
        }
      }
      await write("Campaigns", [{ sources: [campaignId], data: plan.campaign }]);
      draft = ids.Campaigns[campaignId];
      for (const item of plan.groupItems) item.data.CampaignId = draft;
      await write("AdGroups", plan.groupItems);
      for (const id of Object.values(ids.AdGroups)) check(!Object.hasOwn(ids.AdGroups, id), `группа ${id} принадлежит исходной кампании`);
      for (const items of [plan.modifierPlan, plan.adItems, plan.audienceItems, plan.keywordItems]) {
        for (const { data } of items) {
          if (data.AdGroupId != null) data.AdGroupId = ids.AdGroups[String(data.AdGroupId)];
          else data.CampaignId = draft;
        }
      }
      await write("BidModifiers", plan.modifierPlan);
      await write("AudienceTargets", plan.audienceItems);
      const alreadyPaused = new Set<Id>();
      const pause = async (key: "AudienceTargets" | "Keywords", rows: Source[]) => write(key, rows.filter((r) => r.State === "SUSPENDED" && (key !== "Keywords" || !alreadyPaused.has(r.Id)))
        .map((r) => ({ sources: [r.Id], data: { Id: ids[key][r.Id] } })), "suspend");
      await pause("AudienceTargets", plan.audiences);

      // AdGroups.add creates ---autotargeting. Update that row, never add a second active one.
      if (plan.groupItems.length) {
        stage = "Keywords.get (автотаргетинг черновика)";
        const generated = await readAll(client, "Keywords", { SelectionCriteria: { CampaignIds: [draft] }, FieldNames: ["Id", "CampaignId", "AdGroupId", "Keyword", "State"] });
        const targets = new Map<Id, Source>();
        for (const k of generated) {
          check(k.CampaignId === draft && k.AdGroupId && k.Keyword === AUTO && !targets.has(k.AdGroupId), `неожиданная фраза ${k.Id} в черновике`);
          targets.set(k.AdGroupId, k);
        }
        const updates: Item[] = [], bids: Item[] = [];
        for (const [group, source] of plan.autos) {
          const newGroup = ids.AdGroups[group];
          const target = targets.get(newGroup);
          targets.delete(newGroup);
          if (!target || (target.State === "SUSPENDED" && source.State !== "SUSPENDED")) {
            // Keywords.add enables the disabled default in network-only groups.
            plan.keywordItems.push({ sources: [source.Id], data: { ...source.data, AdGroupId: newGroup } });
            continue;
          }
          ids.Keywords[source.Id] = target.Id;
          if (target.State === "SUSPENDED") alreadyPaused.add(source.Id);
          updates.push({ sources: [source.Id], data: { Id: target.Id, ...pick(source.data, ["UserParam1", "UserParam2", "AutotargetingSettings"]) } });
          const bid = pick(source.data, ["AutotargetingSearchBidIsAuto"]);
          if (source.data.Bid) bid.SearchBid = source.data.Bid;
          if (source.data.ContextBid) bid.NetworkBid = source.data.ContextBid;
          if (Object.keys(bid).length) bids.push({ sources: [source.Id], data: { KeywordId: target.Id, ...bid } });
        }
        for (const t of targets.values()) check(t.State === "SUSPENDED", `Директ добавил автотаргетинг ${t.Id}, которого не было в оригинале`);
        await write("Keywords", updates, "update");
        await write("KeywordBids", bids, "set");
      }
      await write("Keywords", plan.keywordItems);
      await pause("Keywords", plan.keywords);
      await write("Ads", plan.adItems);
      return ok({ AddResults: [{ Id: draft }], StartDate: plan.campaign.StartDate, ids, warnings });
    } catch (e) {
      if (!stage) return fail(e);
      draft = ids.Campaigns[campaignId];
      const status = draft ? `Неполный черновик, ID ${draft}` : "Создание черновика не подтверждено";
      return fail(`${status}. ${stage}. Не повторяйте без проверки в Директе. ${e instanceof Error ? e.message : e}\n${JSON.stringify({ ids, warnings })}`);
    }
  });
}
