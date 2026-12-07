import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { YandexDirectClient } from "../client.js";
import { buildPage, compact, fail, isoDate, lenientEnumArray, MAX_TOOL_LIMIT, normalizeMoney, ok, okOrPartial, READ_ONLY, stringList, WRITE_CREATE, WRITE_DELETE, WRITE_UPDATE, V501_ROUTE_NOTE } from "./util.js";
import { normalizeStrategyMoney, STRATEGY_READ_FIELDS, strategyToMicros } from "./strategy.js";

// Types accepted by campaigns.get SelectionCriteria.Types. UNIFIED_CAMPAIGN is the
// "Единая перформанс-кампания" (ЕПК) — the type new performance campaigns are created as.
// Yandex is consolidating the legacy types into it, so without UNIFIED_CAMPAIGN a
// type-filtered query silently omits every performance campaign. Only v501 reports the type
// (client.ts routes campaigns there; v5 calls an ЕПК TEXT_CAMPAIGN). Legacy types are kept:
// existing (not-yet-migrated) campaigns still report them and remain filterable.
const CAMPAIGN_TYPES = [
  "TEXT_CAMPAIGN",
  "MOBILE_APP_CAMPAIGN",
  "DYNAMIC_TEXT_CAMPAIGN",
  "CPM_BANNER_CAMPAIGN",
  "SMART_CAMPAIGN",
  "MCBANNER_CAMPAIGN",
  "UNIFIED_CAMPAIGN",
] as const;

const CAMPAIGN_STATES = ["ON", "OFF", "SUSPENDED", "ENDED", "CONVERTED", "ARCHIVED"] as const;
const CAMPAIGN_STATUSES = ["ACCEPTED", "DRAFT", "MODERATION", "REJECTED"] as const;

// campaigns.get FieldNames as v501 lists them (checked live 2026-10-30). Type-specific
// settings (strategy, TextCampaign.*, UnifiedCampaign.*) are separate *FieldNames params,
// not values here — an enum keeps the model from sending them and drawing code 8000.
// DailyBudget is gone: Yandex retires it on 2026-11-30; the budget is the weekly
// WeeklySpendLimit inside BiddingStrategy.
const CAMPAIGN_FIELDS = [
  "BlockedIps", "ExcludedSites", "Currency", "Notification", "EndDate", "Funds",
  "ClientInfo", "Id", "Name", "NegativeKeywords", "RepresentedBy", "StartDate", "CreateTime",
  "Statistics", "State", "Status", "StatusPayment", "StatusClarification", "SourceId",
  "TimeTargeting", "TimeZone", "Type",
] as const;

// What a model reaches for instead of the enum (guesses from other ad systems and from the
// names of the response blocks). SUSPENDED is "stopped by the user"; OFF covers drafts,
// moderation and exhausted funds, so "paused" maps to SUSPENDED only.
const TYPE_ALIASES = {
  TEXT: "TEXT_CAMPAIGN", UNIFIED: "UNIFIED_CAMPAIGN", UNIFIED_PERFORMANCE_CAMPAIGN: "UNIFIED_CAMPAIGN",
  PERFORMANCE_CAMPAIGN: "UNIFIED_CAMPAIGN", EPK: "UNIFIED_CAMPAIGN", "ЕПК": "UNIFIED_CAMPAIGN",
  MOBILE_APP: "MOBILE_APP_CAMPAIGN", DYNAMIC_CAMPAIGN: "DYNAMIC_TEXT_CAMPAIGN", DYNAMIC_TEXT: "DYNAMIC_TEXT_CAMPAIGN",
  CPM_BANNER: "CPM_BANNER_CAMPAIGN", CPM_CAMPAIGN: "CPM_BANNER_CAMPAIGN", SMART: "SMART_CAMPAIGN",
  MCBANNER: "MCBANNER_CAMPAIGN",
} as const;
const STATE_ALIASES = {
  ACTIVE: "ON", ENABLED: "ON", RUNNING: "ON", PAUSED: "SUSPENDED", STOPPED: "SUSPENDED", ARCHIVE: "ARCHIVED",
  FINISHED: "ENDED", COMPLETED: "ENDED",
} as const;
const STATUS_ALIASES = {
  APPROVED: "ACCEPTED", PENDING: "MODERATION", ON_MODERATION: "MODERATION", IN_MODERATION: "MODERATION",
  DECLINED: "REJECTED",
} as const;
// DailyBudget is answered with the block that holds the weekly budget; it is never sent.
const FIELD_ALIASES = {
  DailyBudget: "BiddingStrategy", WeeklySpendLimit: "BiddingStrategy", Budget: "BiddingStrategy",
  Strategy: "BiddingStrategy", TextCampaign: "BiddingStrategy", UnifiedCampaign: "BiddingStrategy",
  Goals: "PriorityGoals", StatusModeration: "Status", CampaignId: "Id", CampaignName: "Name", CampaignType: "Type",
} as const;
const STRATEGY_FIELD_SET: ReadonlySet<string> = new Set(STRATEGY_READ_FIELDS);
const FIELD_HINT =
  "Показы, клики и расход отдаёт get_statistics; настройки, которых нет в списке, — raw_request (campaigns.get).";

const DEFAULT_FIELDS = [
  "Id",
  "Name",
  "Type",
  "Status",
  "State",
  "StartDate",
  "Currency",
];

/**
 * The retired DailyBudget parameters stay in the schema on purpose: the MCP SDK strips
 * arguments the schema does not know, so a client with a cached tools/list (ChatGPT keeps
 * it per chat) would send them, get them dropped and create or update a campaign without
 * its budget while seeing success. Keeping them lets the handler refuse explicitly.
 */
function deprecatedDailyBudget(hint: string) {
  const note = `Устарело: дневного бюджета в Директе больше нет (с 30.11.2026) — вызов с этим параметром отклоняется. ${hint}`;
  return {
    dailyBudgetAmount: z.number().optional().describe(note),
    dailyBudgetMode: z.enum(["STANDARD", "DISTRIBUTED"]).optional().describe(note),
  };
}

function rejectDailyBudget(args: { dailyBudgetAmount?: number; dailyBudgetMode?: string }, hint: string) {
  if (args.dailyBudgetAmount === undefined && args.dailyBudgetMode === undefined) return undefined;
  return fail(
    "dailyBudgetAmount и dailyBudgetMode больше не поддерживаются: с 30.11.2026 дневного бюджета (DailyBudget) " +
      `в Директе нет, бюджет недельный и является частью стратегии. ${hint}`,
  );
}

const TEXT_BUDGET_HINT =
  "У текстовой кампании недельный бюджет есть только у автостратегий: передать biddingStrategy, например " +
  "{Search: {BiddingStrategyType: \"WB_MAXIMUM_CLICKS\", WbMaximumClicks: {WeeklySpendLimit: <сумма>}}, " +
  "Network: {BiddingStrategyType: \"SERVING_OFF\"}}. У ручных ставок (HIGHEST_POSITION) TextCampaign бюджета нет.";
const CREATE_BUDGET_HINT = TEXT_BUDGET_HINT;
const UPDATE_BUDGET_HINT =
  "Менять бюджет — set_campaign_strategy (WeeklySpendLimit в структуре параметров автостратегии; у ручных ставок — HighestPosition: {WeeklySpendLimit}, только у ЕПК).";

/**
 * Manual search bids with the network disabled; SERVING_OFF keeps a new campaign from
 * spending on the network unexpectedly. TextCampaign manual bids carry no budget: the API
 * rejects HighestPosition there (8000, checked live 2026-11-07) — it exists only in ЕПК.
 */
const DEFAULT_BIDDING_STRATEGY = {
  Search: { BiddingStrategyType: "HIGHEST_POSITION" },
  Network: { BiddingStrategyType: "SERVING_OFF" },
};

export function registerCampaignTools(server: McpServer, client: YandexDirectClient): void {
  server.registerTool(
    "list_campaigns",
    {
      title: "Список кампаний",
      annotations: READ_ONLY,
      description:
        "Возвращает список кампаний с необязательными фильтрами по id, типу, состоянию и статусу. Запрос идёт в API v501 (в песочнице — в v5): только он отдаёт Единую перформанс-кампанию с типом UNIFIED_CAMPAIGN (v5 называет её TEXT_CAMPAIGN; ответ v5 доступен через raw_request с apiVersion \"v5\"). Денежные поля (Funds общего счёта — Sum, Balance, SumAvailableForTransfer, Spend) отдаются в валюте аккаунта. " +
          "Бюджет кампании — недельный (WeeklySpendLimit) и у ручных ставок, и у автостратегий; он лежит внутри BiddingStrategy и виден только при strategy: true (дневного бюджета DailyBudget у API больше нет). " +
          "strategy: true добавляет блок TextCampaign/UnifiedCampaign со стратегией (BiddingStrategy), ключевыми целями (PriorityGoals), счётчиками Метрики, моделью атрибуции, пакетной стратегией и переносом бюджета (WeeklyBudgetRollover — сколько добавлено к недельному бюджету за счёт неиспользованного на прошлой неделе, до 30%; null — перенос не применяется или данных нет) — деньги в нём тоже в валюте аккаунта, а сам объект BiddingStrategy в этом виде принимает set_campaign_strategy.",
      inputSchema: {
        ids: z.array(z.number().int()).optional().describe("Фильтр по id кампаний."),
        types: lenientEnumArray(CAMPAIGN_TYPES, { aliases: TYPE_ALIASES }).optional().describe("Фильтр по типам кампаний."),
        states: lenientEnumArray(CAMPAIGN_STATES, { aliases: STATE_ALIASES })
          .optional()
          .describe("Фильтр по состояниям кампаний (ON — идут показы, SUSPENDED — остановлена)."),
        statuses: lenientEnumArray(CAMPAIGN_STATUSES, { aliases: STATUS_ALIASES })
          .optional()
          .describe("Фильтр по статусам модерации."),
        fieldNames: lenientEnumArray([...CAMPAIGN_FIELDS, ...STRATEGY_READ_FIELDS], { aliases: FIELD_ALIASES, hint: FIELD_HINT })
          .optional()
          .describe("Какие поля кампании вернуть. Поля стратегии (BiddingStrategy, PriorityGoals, …) приходят в блоке TextCampaign/UnifiedCampaign; все сразу — strategy: true."),
        strategy: z
          .boolean()
          .optional()
          .describe("Вернуть стратегию показа и ключевые цели (блок TextCampaign или UnifiedCampaign)."),
        limit: z.number().int().min(1).max(MAX_TOOL_LIMIT).optional().describe("Максимум объектов на страницу."),
        offset: z.number().int().min(0).optional().describe("Смещение постраничной выдачи (сколько объектов пропустить)."),
        autoPaginate: z
          .boolean()
          .optional()
          .describe("Забрать все страницы, идя по LimitedBy (limit тогда не ограничивает общий объём)."),
      },
    },
    async ({ ids, types, states, statuses, fieldNames, strategy, limit, offset, autoPaginate }) => {
      try {
        const selection = compact({
          Ids: ids?.length ? ids : undefined,
          Types: types?.length ? types : undefined,
          States: states?.length ? states : undefined,
          Statuses: statuses?.length ? statuses : undefined,
        });
        const campaignFields = fieldNames?.filter((f) => !STRATEGY_FIELD_SET.has(f)) ?? [];
        const strategyFields = strategy ? STRATEGY_READ_FIELDS : fieldNames?.filter((f) => STRATEGY_FIELD_SET.has(f)) ?? [];
        const params: Record<string, unknown> = {
          SelectionCriteria: selection,
          // Only strategy fields asked: the ids and types still tell the campaigns apart.
          FieldNames: campaignFields.length ? campaignFields : strategyFields.length && fieldNames?.length ? ["Id", "Name", "Type"] : DEFAULT_FIELDS,
        };
        if (strategyFields.length) {
          // Both blocks may be asked for at once: each campaign answers only its own (checked live).
          params.TextCampaignFieldNames = strategyFields;
          params.UnifiedCampaignFieldNames = strategyFields;
        }
        const page = buildPage(limit, offset);
        if (page) params.Page = page;
        const result = autoPaginate
          ? await client.getAll("campaigns", params)
          : await client.call("campaigns", "get", params);
        return ok(normalizeStrategyMoney(normalizeMoney(result)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_text_campaign",
    {
      title: "Создать текстовую кампанию",
      annotations: WRITE_CREATE,
      description:
        "Создаёт кампанию TextCampaign (текстово-графические объявления). Без biddingStrategy применяются ручные ставки на поиске с отключёнными сетями (Search HIGHEST_POSITION, Network SERVING_OFF) — у ручных ставок текстовой кампании бюджета в API нет. " +
          "Чтобы ограничить расход, включить автостратегию или сети, передать biddingStrategy целиком — {Search, Network}, недельный бюджет внутри него (WeeklySpendLimit в структуре параметров автостратегии). Дневного бюджета у Директа больше нет." +
        ` ${V501_ROUTE_NOTE}`,
      inputSchema: {
        name: z.string().min(1).describe("Название кампании."),
        startDate: isoDate().describe("Дата начала в формате YYYY-MM-DD."),
        endDate: isoDate().optional().describe("Дата окончания в формате YYYY-MM-DD."),
        weeklyBudgetAmount: z
          .number()
          .optional()
          .describe(`Устарело: вызов с этим параметром отклоняется. ${TEXT_BUDGET_HINT}`),
        biddingStrategy: z
          .record(z.any())
          .optional()
          .describe(
            "Полный объект BiddingStrategy {Search, Network} в формате API, деньги (WeeklySpendLimit, BidCeiling, " +
              "AverageCpc, AverageCpa, Cpa…) в валюте аккаунта. Заменяет значение по умолчанию.",
          ),
        ...deprecatedDailyBudget(CREATE_BUDGET_HINT),
      },
    },
    async ({ name, startDate, endDate, weeklyBudgetAmount, biddingStrategy, ...deprecated }) => {
      try {
        const rejected = rejectDailyBudget(deprecated, CREATE_BUDGET_HINT);
        if (rejected) return rejected;
        // Kept in the schema for clients with a cached tools/list (1.13.0 offered it): refuse, don't drop.
        if (weeklyBudgetAmount !== undefined) {
          return fail(`weeklyBudgetAmount не поддерживается. ${TEXT_BUDGET_HINT}`);
        }
        if (biddingStrategy && (!biddingStrategy.Search || !biddingStrategy.Network)) {
          return fail("biddingStrategy должен содержать оба объекта стратегии: Search и Network.");
        }
        const campaign = compact({
          Name: name,
          StartDate: startDate,
          EndDate: endDate,
          TextCampaign: {
            BiddingStrategy: biddingStrategy ? strategyToMicros(biddingStrategy) : DEFAULT_BIDDING_STRATEGY,
          },
        });
        const result = await client.call("campaigns", "add", { Campaigns: [campaign] });
        return okOrPartial(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "campaign_action",
    {
      title: "Действие с кампаниями",
      annotations: WRITE_DELETE,
      description:
        "Выполняет действие над кампаниями по id: suspend, resume, archive, unarchive или delete." +
        ` ${V501_ROUTE_NOTE}`,
      inputSchema: {
        action: z.enum(["suspend", "resume", "archive", "unarchive", "delete"]),
        ids: z.array(z.number().int()).min(1).describe("Id кампаний, к которым применить действие."),
      },
    },
    async ({ action, ids }) => {
      try {
        const result = await client.call("campaigns", action, {
          SelectionCriteria: { Ids: ids },
        });
        return okOrPartial(result);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_campaign",
    {
      title: "Обновить кампанию",
      annotations: WRITE_UPDATE,
      description:
        "Обновляет название, дату окончания и/или минус-фразы кампании (campaigns/update). " +
        "Бюджет здесь не меняется: у Директа он недельный и является частью стратегии — set_campaign_strategy " +
        "(WeeklySpendLimit в структуре параметров автостратегии; у ручных ставок — HighestPosition: {WeeklySpendLimit}, только у ЕПК)." +
        ` ${V501_ROUTE_NOTE}`,
      inputSchema: {
        id: z.number().int().describe("Id кампании, которую нужно обновить."),
        name: z.string().min(1).optional().describe("Новое название кампании."),
        endDate: isoDate().optional().describe("Новая дата окончания в формате YYYY-MM-DD."),
        negativeKeywords: z
          .array(z.string())
          .optional()
          .describe("Заменяет минус-фразы кампании; пустой массив очищает их. Чтобы дописать или убрать отдельные фразы, не затирая список, — update_negative_keywords."),
        ...deprecatedDailyBudget(UPDATE_BUDGET_HINT),
      },
    },
    async ({ id, name, endDate, negativeKeywords, ...deprecated }) => {
      try {
        const rejected = rejectDailyBudget(deprecated, UPDATE_BUDGET_HINT);
        if (rejected) return rejected;
        const campaign = compact({
          Id: id,
          Name: name,
          EndDate: endDate,
          NegativeKeywords: stringList(negativeKeywords),
        });
        if (Object.keys(campaign).length === 1) {
          return fail("Нужно указать хотя бы одно поле для обновления.");
        }
        const result = await client.call("campaigns", "update", { Campaigns: [campaign] });
        return okOrPartial(result);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
