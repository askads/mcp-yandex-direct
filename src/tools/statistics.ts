import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { REPORT_DEADLINE_MS, type YandexDirectClient } from "../client.js";
import { fail, isoDate, lenientEnum, lenientEnumArray, ok, READ_ONLY, reportName, toMicros } from "./util.js";
import { aggregateReport, countDataRows, MAX_TOP_N, truncateTsv } from "./statistics.aggregate.js";
import { compareReports, TIME_FIELDS } from "./statistics.compare.js";
import {
  fieldProblem,
  filterProblem,
  inferReportType,
  REPORT_FIELD_ALIASES,
  REPORT_FIELDS,
  REPORT_TYPES,
  resolveFilterField,
  type ReportType,
} from "./statistics.fields.js";

export { REPORT_FIELDS, REPORT_TYPES };

const REPORT_TYPE_ALIASES = {
  ACCOUNT: "ACCOUNT_PERFORMANCE_REPORT", CAMPAIGN: "CAMPAIGN_PERFORMANCE_REPORT", CAMPAIGNS: "CAMPAIGN_PERFORMANCE_REPORT",
  ADGROUP: "ADGROUP_PERFORMANCE_REPORT", AD_GROUP_PERFORMANCE_REPORT: "ADGROUP_PERFORMANCE_REPORT",
  AD: "AD_PERFORMANCE_REPORT", ADS: "AD_PERFORMANCE_REPORT", CRITERIA: "CRITERIA_PERFORMANCE_REPORT",
  KEYWORD: "CRITERIA_PERFORMANCE_REPORT", KEYWORDS: "CRITERIA_PERFORMANCE_REPORT",
  KEYWORD_PERFORMANCE_REPORT: "CRITERIA_PERFORMANCE_REPORT", KEYWORDS_PERFORMANCE_REPORT: "CRITERIA_PERFORMANCE_REPORT",
  SEARCH_QUERY: "SEARCH_QUERY_PERFORMANCE_REPORT", SEARCH_QUERIES: "SEARCH_QUERY_PERFORMANCE_REPORT",
  SEARCH_QUERY_REPORT: "SEARCH_QUERY_PERFORMANCE_REPORT", CUSTOM: "CUSTOM_REPORT",
} as const;

const FIELD_HINT = (received: string): string | undefined =>
  /_\d+(_|$)/.test(received)
    ? "Колонки по отдельным целям задаёт параметр goals, а не имя поля."
    : /^(PurchaseGoals|AudienceTargetId|DynamicTextAdTargetId|SmartAdTargetId)$/i.test(received)
      ? "Это поле работает только в filters, колонкой его не вывести."
      : undefined;

const OPERATOR_ALIASES = {
  EQ: "EQUALS", EQUAL: "EQUALS", NE: "NOT_EQUALS", NEQ: "NOT_EQUALS", NOT_EQUAL: "NOT_EQUALS", GT: "GREATER_THAN",
  GREATER: "GREATER_THAN", LT: "LESS_THAN", LESS: "LESS_THAN", STARTS_WITH: "STARTS_WITH_IGNORE_CASE",
  NOT_STARTS_WITH: "DOES_NOT_START_WITH_IGNORE_CASE",
} as const;

/** Full documented DateRangeType list (AUTO = the period Yandex may still restate). */
const DATE_RANGES = [
  "TODAY",
  "YESTERDAY",
  "LAST_3_DAYS",
  "LAST_5_DAYS",
  "LAST_7_DAYS",
  "LAST_14_DAYS",
  "LAST_30_DAYS",
  "LAST_90_DAYS",
  "LAST_365_DAYS",
  "THIS_WEEK_MON_TODAY",
  "THIS_WEEK_SUN_TODAY",
  "LAST_WEEK",
  "LAST_BUSINESS_WEEK",
  "LAST_WEEK_SUN_SAT",
  "THIS_MONTH",
  "LAST_MONTH",
  "ALL_TIME",
  "CUSTOM_DATE",
  "AUTO",
] as const;

/**
 * Money fields a Filter can compare against. Reports takes their Filter.Values in micros
 * even with returnMoneyInMicros=false (checked live: Cost GREATER_THAN 40000 kept a 33k
 * campaign), so the tool converts the caller's account-currency values at the boundary.
 */
const MONEY_FILTER_FIELDS = new Set(["Cost", "AvgCpc", "AvgCpm", "AvgEffectiveBid", "CostPerConversion", "Revenue", "Profit"]);

/** Documented attribution models; LC is the API default. */
const ATTRIBUTION_MODELS = ["FCCD", "LC", "LSCCD", "AUTO"] as const;
/** The retired models and what the docs say they became (reports spec, AttributionModels). */
const ATTRIBUTION_ALIASES = {
  LSC: "LSCCD", FC: "FCCD", LYDC: "AUTO", LYDCCD: "AUTO", LAST_CLICK: "LC", FIRST_CLICK: "FCCD",
  LAST_SIGNIFICANT_CLICK: "LSCCD",
} as const;

/** Documented SelectionCriteria.Filter operators. */
const FILTER_OPERATORS = [
  "EQUALS",
  "NOT_EQUALS",
  "IN",
  "NOT_IN",
  "LESS_THAN",
  "GREATER_THAN",
  "STARTS_WITH_IGNORE_CASE",
  "DOES_NOT_START_WITH_IGNORE_CASE",
  "STARTS_WITH_ANY_IGNORE_CASE",
  "DOES_NOT_START_WITH_ALL_IGNORE_CASE",
] as const;

const METRICS = ["Impressions", "Clicks", "Cost", "Ctr", "AvgCpc"];

/**
 * Default columns per report type. Each report type allows a different set of
 * dimension fields — e.g. ACCOUNT_PERFORMANCE_REPORT rejects CampaignName — so
 * a single shared default cannot work. All sets below are verified against the
 * live Reports service.
 *
 * `Date` is intentionally OMITTED from the defaults: in the Reports service Date
 * is a grouping dimension, so including it splits the report by day (one row per
 * object × day → up to ×30 rows on LAST_30_DAYS). The default is a period-
 * aggregate (one row per object); a caller asking about daily dynamics/trends
 * adds "Date" to fieldNames explicitly.
 */
export const DEFAULT_FIELDS_BY_TYPE: Record<ReportType, string[]> = {
  ACCOUNT_PERFORMANCE_REPORT: [...METRICS],
  CAMPAIGN_PERFORMANCE_REPORT: ["CampaignId", "CampaignName", ...METRICS],
  ADGROUP_PERFORMANCE_REPORT: ["CampaignName", "AdGroupId", "AdGroupName", ...METRICS],
  AD_PERFORMANCE_REPORT: ["CampaignName", "AdGroupName", "AdId", ...METRICS],
  CRITERIA_PERFORMANCE_REPORT: [
    "CampaignName",
    "AdGroupName",
    "CriterionId",
    "Criterion",
    ...METRICS,
  ],
  SEARCH_QUERY_PERFORMANCE_REPORT: ["CampaignName", "Query", ...METRICS],
  // No natural default — CUSTOM_REPORT exists for caller-chosen dimensions.
  CUSTOM_REPORT: ["CampaignId", "CampaignName", ...METRICS],
};

export function registerStatisticsTools(server: McpServer, client: YandexDirectClient): void {
  server.registerTool(
    "get_statistics",
    {
      title: "Статистика",
      annotations: READ_ONLY,
      description:
        "Запрашивает отчёт по эффективности через сервис Reports Яндекс Директа. По умолчанию отчёт АГРЕГИРОВАН за весь период (одна строка на объект) — добавлять \"Date\" в fieldNames только для динамики по дням или вопросов о трендах. Почасовой статистики в Reports нет: минимум — сутки, внутридневную динамику дают только повторные снимки TODAY. Готового ROAS нет — считать Revenue / Cost; GoalsRoi — это ROI ((Revenue − Cost) / Cost), не ROAS. Revenue, Profit, GoalsRoi и конверсии заполняются только по целям Метрики с ценностью. ALL_TIME без фильтра по кампаниям отклоняется для отчётов SEARCH_QUERY/CRITERIA: нужно передать campaignIds или ограниченный период. SEARCH_QUERY_PERFORMANCE_REPORT возвращает не сырые строки, а ВЫЧИСЛЕННУЮ СВОДКУ (итоги по ВСЕМ строкам + детализация top-N + свёртка хвоста + количество строк без кликов и без конверсий); её форму задают sortBy/topN/minCost/queryContains/zeroClicksOnly/zeroConversionsOnly, а для подсчётов по конверсиям нужно добавить Conversions в fieldNames. Остальные типы отчётов возвращают строки, разделённые табуляцией (без заголовка). " +
          "compareTo — сравнение двух периодов: инструмент запускает ДВЕ задачи Reports (текущий период dateFrom/dateTo и compareTo) и возвращает JSON, где строки сопоставлены по разрезам отчёта (matchKey; название кампании или группы не учитывается, если запрошен её id — переименование не ломает сопоставление), с current, previous, delta и deltaPct по каждой метрике. Это только значения Яндекса и их разность: вклад факторов (расход = показы × CTR × CPC) инструмент не считает — при объяснении изменений считать по колонкам ответа и называть порядок факторов. Последние ~3 дня статистики Яндекс может пересчитать.",
      inputSchema: {
        reportType: lenientEnum(REPORT_TYPES, {
          aliases: REPORT_TYPE_ALIASES,
          hint: "REACH_AND_FREQUENCY_PERFORMANCE_REPORT (медийные кампании) инструмент не строит.",
        })
          .optional()
          .describe(
            "Тип отчёта. По умолчанию CAMPAIGN_PERFORMANCE_REPORT; если ему не подходят поля из fieldNames — CUSTOM_REPORT (с Query — SEARCH_QUERY_PERFORMANCE_REPORT).",
          ),
        dateRangeType: lenientEnum(DATE_RANGES, {
          aliases: { CUSTOM: "CUSTOM_DATE", CUSTOM_RANGE: "CUSTOM_DATE", LAST_YEAR: "LAST_365_DAYS" },
          hint: "Другой период задаётся датами dateFrom и dateTo.",
        })
          .optional()
          .describe("Предустановленный период. Если заданы dateFrom/dateTo, подставляется CUSTOM_DATE."),
        dateFrom: isoDate().optional().describe("Дата начала YYYY-MM-DD (обязательна для CUSTOM_DATE)."),
        dateTo: isoDate().optional().describe("Дата окончания YYYY-MM-DD (обязательна для CUSTOM_DATE)."),
        fieldNames: lenientEnumArray(REPORT_FIELDS, { aliases: REPORT_FIELD_ALIASES, hint: FIELD_HINT })
          .optional()
          .describe(
            "Колонки отчёта (должны быть допустимы для его типа). Сверх базовых метрик: Conversions, " +
              "ConversionRate, CostPerConversion, Revenue, Profit, GoalsRoi. Разрезы CUSTOM_REPORT: Date, Device, " +
              "Age, Gender, LocationOfPresenceName, Placement, AdNetworkType, Slot и др.",
          ),
        campaignIds: z.array(z.number().int()).optional().describe("Ограничить отчёт этими id кампаний."),
        filters: z
          .array(
            z.object({
              field: z.string().describe("Поле для фильтрации (должно быть допустимо для типа отчёта)."),
              operator: lenientEnum(FILTER_OPERATORS, {
                aliases: OPERATOR_ALIASES,
                hint: "Операторов «содержит» и «больше или равно» у Reports нет.",
              }).describe("Оператор сравнения."),
              values: z.array(z.string()).min(1).describe("Значения; числа передавать строками, деньги — в валюте аккаунта."),
            }),
          )
          .optional()
          .describe(
            "Произвольные условия SelectionCriteria.Filter, складываются с campaignIds по И; одно поле — одно условие. " +
              "Например Clicks GREATER_THAN 0 или Device EQUALS MOBILE. По названиям (CampaignName, AdGroupName) и датам фильтра нет — campaignIds, AdGroupId, dateFrom/dateTo.",
          ),
        goals: z
          .array(z.string())
          .min(1)
          .max(10)
          .optional()
          .describe(
            "Id целей Яндекс Метрики (не более 10). Без них Conversions и Revenue считаются по всем целям " +
              "кампании; с ними колонки приходят как <поле>_<idЦели>_<модель> (по одной на цель × модель). " +
              "Для SEARCH_QUERY_PERFORMANCE_REPORT и compareTo сводка разбирает только одну цель и одну модель (ограничение инструмента, не API).",
          ),
        attributionModels: lenientEnumArray(ATTRIBUTION_MODELS, { aliases: ATTRIBUTION_ALIASES })
          .optional()
          .describe(
            "Модели атрибуции для конверсий по целям из goals; без goals не применяются (API их тогда не принимает). По умолчанию LC (последний переход).",
          ),
        includeVat: z.boolean().optional().describe("Включать ли НДС в расход. По умолчанию true."),
        compareTo: z
          .object({
            dateFrom: isoDate().describe("Начало периода для сравнения, YYYY-MM-DD."),
            dateTo: isoDate().describe("Конец периода для сравнения, YYYY-MM-DD."),
          })
          .optional()
          .describe(
            "Период, с которым сравнить текущий (dateFrom/dateTo, обязательны). Лучше той же длины. " +
              "Не для SEARCH_QUERY_PERFORMANCE_REPORT и не с Date/Week/Month/Quarter/Year в fieldNames. " +
              "sortBy задаёт сортировку по |delta|, topN — сколько строк показать.",
          ),
        // Aggregation controls — apply to SEARCH_QUERY_PERFORMANCE_REPORT (computed summary).
        sortBy: lenientEnum(["Cost", "Clicks", "Impressions", "Conversions", "Ctr", "AvgCpc"], {
          aliases: { CPC: "AvgCpc", Spend: "Cost" },
        })
          .optional()
          .describe("Метрика для ранжирования строк детализации. По умолчанию Cost."),
        order: lenientEnum(["asc", "desc"], { aliases: { ascending: "asc", descending: "desc" } }).optional().describe("Порядок сортировки строк детализации. По умолчанию desc."),
        topN: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Максимум строк детализации в сводке. По умолчанию 50, больше ${MAX_TOP_N} не отдаётся (значение выше урезается до ${MAX_TOP_N}).`),
        minCost: z.number().min(0).optional().describe("Включать в детализацию только строки с Cost >= этого значения."),
        queryContains: z
          .string()
          .optional()
          .describe("Включать только строки, где запрос или условие содержит эту подстроку (без учёта регистра)."),
        zeroClicksOnly: z.boolean().optional().describe("Включать в детализацию только строки с 0 кликов."),
        zeroConversionsOnly: z
          .boolean()
          .optional()
          .describe("Только строки с clicks>0 и 0 конверсий (нужно Conversions в fieldNames)."),
      },
    },
    async ({
      reportType,
      dateRangeType,
      dateFrom,
      dateTo,
      fieldNames,
      campaignIds,
      filters: rawFilters,
      goals,
      attributionModels,
      includeVat,
      compareTo,
      sortBy,
      order,
      topN: rawTopN,
      minCost,
      queryContains,
      zeroClicksOnly,
      zeroConversionsOnly,
    }) => {
      try {
        const topN = rawTopN === undefined ? undefined : Math.min(rawTopN, MAX_TOP_N);
        const filters = rawFilters?.map((f) => ({ ...f, field: resolveFilterField(f.field.trim()) }));
        const byCampaign =
          !!campaignIds?.length ||
          !!filters?.some((f) => f.field === "CampaignId" && (f.operator === "IN" || f.operator === "EQUALS"));
        let type: ReportType =
          reportType ?? inferReportType([...(fieldNames ?? []), ...(filters ?? []).map((f) => f.field)]);
        // The account report takes no CampaignId (docs: "Допустимые поля"; code 4001 in the
        // field). CUSTOM_REPORT adds no grouping of its own, so it gives the same totals.
        const defaultFields = DEFAULT_FIELDS_BY_TYPE[type];
        if (type === "ACCOUNT_PERFORMANCE_REPORT" && (campaignIds?.length || filters?.some((f) => f.field === "CampaignId"))) {
          type = "CUSTOM_REPORT";
        }
        const problem = fieldProblem(type, fieldNames ?? []) ?? filterProblem(type, filters ?? [], !!campaignIds?.length);
        if (problem) return fail(problem);
        // A single date bound is ambiguous: silently falling back to LAST_30_DAYS hides the
        // mistake. Require both dates or neither.
        if ((dateFrom === undefined) !== (dateTo === undefined)) {
          return fail(
            "Нужно указать обе даты — dateFrom и dateTo (YYYY-MM-DD) — либо ни одной: одна граница периода неоднозначна.",
          );
        }
        // An explicit date pair must win over a predefined dateRangeType, otherwise passing
        // dates alongside e.g. LAST_7_DAYS would silently ignore the dates.
        let range = dateRangeType ?? (dateFrom && dateTo ? "CUSTOM_DATE" : "LAST_30_DAYS");
        if (dateFrom && dateTo) range = "CUSTOM_DATE";

        // L3: ALL_TIME без фильтра по кампании для построчных «тяжёлых» отчётов тянет
        // весь аккаунт за всё время → взрыв размера. Падаем громко, до запроса.
        const heavy =
          type === "SEARCH_QUERY_PERFORMANCE_REPORT" || type === "CRITERIA_PERFORMANCE_REPORT";
        const badMoney = filters?.find(
          (f) => MONEY_FILTER_FIELDS.has(f.field) && f.values.some((v) => !Number.isFinite(Number(v)) || v.trim() === ""),
        );
        if (badMoney) {
          return fail(`Фильтр по ${badMoney.field} принимает только числа в валюте аккаунта, например "100" или "99.5".`);
        }
        if (range === "ALL_TIME" && heavy && !byCampaign) {
          return fail(
            `ALL_TIME без фильтра по кампаниям недопустим для ${type} (вернётся весь аккаунт, и размер ответа взорвётся). Нужно передать campaignIds или ограниченный период — например LAST_30_DAYS или CUSTOM_DATE.`,
          );
        }

        // The search-query summary reads columns by fieldNames position; with Goals every
        // conversion/revenue field becomes one column per goal × model, which only lines
        // up when there is exactly one pair. Refuse before the request burns a Reports task.
        const goalColumns = (goals?.length ?? 0) * (attributionModels?.length || 1);
        if (type === "SEARCH_QUERY_PERFORMANCE_REPORT" && goalColumns > 1) {
          return fail(
            "Для SEARCH_QUERY_PERFORMANCE_REPORT сводка поддерживает одну цель и одну модель атрибуции. " +
              "Передать одну цель в goals (и не больше одной модели) или вызвать отчёт отдельно для каждой цели.",
          );
        }

        if (compareTo) {
          const compareProblem = !(dateFrom && dateTo)
            ? "Для compareTo нужен и текущий период явными датами — dateFrom и dateTo: границы пресетов вычисляет Яндекс, и сравнение было бы непроверяемым."
            : type === "SEARCH_QUERY_PERFORMANCE_REPORT"
              ? "compareTo не работает с SEARCH_QUERY_PERFORMANCE_REPORT (у него своя сводка) — сравнивать по CAMPAIGN/ADGROUP/CRITERIA или CUSTOM_REPORT."
              : (fieldNames ?? []).some((f) => TIME_FIELDS.includes(f))
                ? "compareTo не сочетается с Date/Week/Month/Quarter/Year в fieldNames: периоды и так разделены. Для динамики по дням — один отчёт с Date."
                : goalColumns > 1
                  ? "compareTo поддерживает одну цель и одну модель атрибуции в goals."
                  : undefined;
          if (compareProblem) return fail(compareProblem);
        }

        const selection: Record<string, unknown> = {};
        if (range === "CUSTOM_DATE") {
          if (!dateFrom || !dateTo) {
            return fail("Для периода CUSTOM_DATE нужны обе даты: dateFrom и dateTo (YYYY-MM-DD).");
          }
          selection.DateFrom = dateFrom;
          selection.DateTo = dateTo;
        }
        // campaignIds is the shorthand; `filters` carries anything else. Both land in one
        // Filter array, which the API ANDs together.
        const filter = [
          ...(campaignIds?.length
            ? [{ Field: "CampaignId", Operator: "IN", Values: campaignIds.map(String) }]
            : []),
          ...(filters ?? []).map((f) => ({
            Field: f.field,
            Operator: f.operator,
            Values: MONEY_FILTER_FIELDS.has(f.field) ? f.values.map((v) => String(toMicros(Number(v)))) : f.values,
          })),
        ];
        if (filter.length) selection.Filter = filter;

        const request = {
          SelectionCriteria: selection,
          FieldNames: fieldNames?.length ? fieldNames : defaultFields,
          ReportType: type,
          DateRangeType: range,
          Format: "TSV",
          IncludeVAT: includeVat === false ? "NO" : "YES",
          IncludeDiscount: "NO",
          // Goals/AttributionModels sit NEXT TO SelectionCriteria, not inside it.
          ...(goals?.length ? { Goals: goals } : {}),
          // The API accepts AttributionModels only next to Goals (code 4000 otherwise).
          ...(goals?.length && attributionModels?.length ? { AttributionModels: attributionModels } : {}),
        };
        const params = { ...request, ReportName: reportName(`mcp-${type}`, request) };

        if (compareTo) {
          // Two Reports tasks, one after the other (client.report keeps the pace between them).
          const started = Date.now();
          const currentTsv = await client.report(params);
          const previous = {
            ...request,
            SelectionCriteria: { ...selection, DateFrom: compareTo.dateFrom, DateTo: compareTo.dateTo },
          };
          // Both reports share one deadline; the second always gets time to be ordered, so a
          // repeat of the call finds the first ready and this one already in the queue.
          const previousTsv = await client.report(
            { ...previous, ReportName: reportName(`mcp-${type}-compare`, previous) },
            { deadlineMs: Math.max(REPORT_DEADLINE_MS - (Date.now() - started), 10_000) },
          );
          return ok(
            compareReports(
              currentTsv,
              previousTsv,
              params.FieldNames,
              { dateFrom: dateFrom!, dateTo: dateTo! },
              compareTo,
              { sortBy, topN },
            ),
          );
        }

        const tsv = await client.report(params);
        // L2: SEARCH_QUERY is high-cardinality → return a computed summary (totals over
        // 100% of rows + top-N + tail), not raw rows. Other types stay raw (bounded by
        // entity count). Handled first: the summary carries its own explicit empty-slice
        // note, so it must not be pre-empted by the raw-row guard below.
        if (type === "SEARCH_QUERY_PERFORMANCE_REPORT") {
          return ok(
            aggregateReport(tsv, params.FieldNames, type, {
              sortBy,
              order,
              topN,
              minCost,
              queryContains,
              zeroClicksOnly,
              zeroConversionsOnly,
            }),
          );
        }
        // A 0-row report for an explicit campaign filter is a legitimate empty slice
        // (paused campaign, no traffic) — Reports cannot distinguish it from a wrong
        // CampaignId. The live Reports body ALWAYS carries the column-header row
        // (skipColumnHeader is not sent), so tsv.trim() is never empty — count data
        // rows (header detection reused from parseRows). Answer with a calm success
        // note (mirroring aggregateReport's empty-slice note): an isError here read
        // as "the request failed, retry", and every retry burns a Reports task + Units.
        if (campaignIds?.length && countDataRows(tsv, params.FieldNames) === 0) {
          return ok(
            `0 строк для campaignIds [${campaignIds.join(", ")}] за ${range} — отчёт построился, ` +
              "но показов и расходов в этом срезе нет. Либо кампании не откручивались за период, " +
              "либо такого id не существует (Reports их не различает; при сомнении сверить id через list_campaigns). " +
              "Не повторять запрос и не расширять фильтр вслепую.",
          );
        }
        // Row/byte caps on the raw TSV: a wide report without a campaign filter can be
        // megabytes — cut it EXPLICITLY (loud trailing note) instead of dumping it all
        // into the context. Units and the daily Reports quota are already spent either
        // way; the note steers the model to narrow the request, not to retry.
        const cut = truncateTsv(tsv, params.FieldNames);
        if (cut.truncated) {
          return ok(
            cut.text +
              `\n[_truncated] Показано строк: ${cut.shownRows} из ${cut.totalRows} — ответ обрезан по лимиту размера. ` +
              "Сузить период (dateFrom/dateTo), передать campaignIds или убрать лишние колонки из fieldNames.",
          );
        }
        return ok(tsv);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
