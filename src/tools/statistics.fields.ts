import { enumResolver, nearest } from "./util.js";

export const REPORT_TYPES = [
  "ACCOUNT_PERFORMANCE_REPORT",
  "CAMPAIGN_PERFORMANCE_REPORT",
  "ADGROUP_PERFORMANCE_REPORT",
  "AD_PERFORMANCE_REPORT",
  "CRITERIA_PERFORMANCE_REPORT",
  "SEARCH_QUERY_PERFORMANCE_REPORT",
  // Arbitrary groupings (Device, Age, Gender, region, placement, …): the caller
  // composes fieldNames from dimensions + metrics.
  "CUSTOM_REPORT",
] as const;

export type ReportType = (typeof REPORT_TYPES)[number];

/**
 * Every value the Reports API accepts in FieldNames (checked live 2026-10-31: all of them pass the
 * enum check). Which ones fit a given report type is FIELD_REPORT_TYPES below.
 */
export const REPORT_FIELDS = [
  "AdFormat", "AdGroupId", "AdGroupName", "AdId", "AdNetworkType", "Age", "AvgClickPosition", "AvgCpc",
  "AvgCpm", "AvgEffectiveBid", "AvgImpressionFrequency", "AvgImpressionPosition", "AvgPageviews",
  "AvgTrafficVolume", "AvgVideoCompleteCost", "BounceRate", "Bounces", "CampaignId", "CampaignName",
  "CampaignUrlPath", "CampaignType", "CarrierType", "Clicks", "ClickType", "ClientLogin", "ConversionRate",
  "Conversions", "Cost", "CostPerConversion", "CPV", "Criteria", "CriteriaId", "CriteriaType", "Criterion",
  "CriterionId", "CriterionType", "Ctr", "Date", "Device", "ExternalNetworkName", "Gender", "GoalsRoi",
  "ImpressionReach", "Impressions", "IncomeGrade", "LocationOfPresenceId", "LocationOfPresenceName",
  "MatchedKeyword", "MatchType", "MobilePlatform", "Month", "Placement", "Profit", "PurchaseRevenue",
  "PurchaseProfit", "PurchaseGoalsRoi", "Quarter", "Query", "Revenue", "RlAdjustmentId", "Sessions", "Slot",
  "TargetingCategory", "TargetingLocationId", "TargetingLocationName", "VideoComplete", "VideoCompleteRate",
  "VideoFirstQuartile", "VideoFirstQuartileRate", "VideoMidpoint", "VideoMidpointRate", "VideoThirdQuartile",
  "VideoThirdQuartileRate", "VideoViews", "VideoViewsRate", "Week", "WeightedCtr", "WeightedImpressions",
  "Year",
] as const;

export type ReportField = (typeof REPORT_FIELDS)[number];

/** What models write instead of the Reports names. Keyword text is the Criterion column. */
export const REPORT_FIELD_ALIASES = {
  Keyword: "Criterion", Phrase: "Criterion", KeywordId: "CriterionId", SearchQuery: "Query", SearchTerm: "Query",
  CPC: "AvgCpc", CPM: "AvgCpm", CPA: "CostPerConversion", CR: "ConversionRate", Spend: "Cost", Spent: "Cost",
  ROI: "GoalsRoi", Reach: "ImpressionReach", Network: "AdNetworkType", DeviceType: "Device", Day: "Date",
} as const;

const FILTER_ONLY_FIELDS = ["Keyword", "AudienceTargetId", "DynamicTextAdTargetId", "SmartAdTargetId", "PurchaseGoals"] as const;

type AnyField = ReportField | (typeof FILTER_ONLY_FIELDS)[number];

const ALL = REPORT_TYPES;
const except = (...skip: ReportType[]): readonly ReportType[] => REPORT_TYPES.filter((t) => !skip.includes(t));
const NO_QUERIES = except("SEARCH_QUERY_PERFORMANCE_REPORT");
const BY_CAMPAIGN = except("ACCOUNT_PERFORMANCE_REPORT");
const BY_GROUP = except("ACCOUNT_PERFORMANCE_REPORT", "CAMPAIGN_PERFORMANCE_REPORT");
const BY_CRITERION: readonly ReportType[] = ["CRITERIA_PERFORMANCE_REPORT", "CUSTOM_REPORT", "SEARCH_QUERY_PERFORMANCE_REPORT"];
const CRITERIA_OR_CUSTOM: readonly ReportType[] = ["CRITERIA_PERFORMANCE_REPORT", "CUSTOM_REPORT"];
const QUERIES_ONLY: readonly ReportType[] = ["SEARCH_QUERY_PERFORMANCE_REPORT"];
/** Fields of REACH_AND_FREQUENCY_PERFORMANCE_REPORT alone — a type this tool does not build. */
const REACH_ONLY: readonly ReportType[] = [];

/**
 * Report types each field may appear in — the "Допустимые поля" table of the Reports docs
 * (yandex.ru/dev/direct/doc/ru/fields-list, read 2026-11-12). The API answers a mismatch
 * with code 4000/4001; checking here names the types that do accept the field.
 */
export const FIELD_REPORT_TYPES: Record<AnyField, readonly ReportType[]> = {
  AdFormat: except("CRITERIA_PERFORMANCE_REPORT", "SEARCH_QUERY_PERFORMANCE_REPORT"),
  AdGroupId: BY_GROUP, AdGroupName: BY_GROUP,
  AdId: ["AD_PERFORMANCE_REPORT", "CUSTOM_REPORT", "SEARCH_QUERY_PERFORMANCE_REPORT"],
  AdNetworkType: NO_QUERIES, Age: NO_QUERIES,
  AvgClickPosition: ALL, AvgCpc: ALL, AvgCpm: REACH_ONLY, AvgEffectiveBid: ALL, AvgImpressionFrequency: REACH_ONLY,
  AvgImpressionPosition: ALL, AvgPageviews: ALL, AvgTrafficVolume: ALL, AvgVideoCompleteCost: REACH_ONLY,
  BounceRate: ALL, Bounces: ALL,
  CampaignId: BY_CAMPAIGN, CampaignName: BY_CAMPAIGN, CampaignUrlPath: BY_CAMPAIGN, CampaignType: ALL,
  CarrierType: NO_QUERIES, Clicks: ALL, ClickType: NO_QUERIES, ClientLogin: ALL,
  ConversionRate: ALL, Conversions: ALL, Cost: ALL, CostPerConversion: ALL, CPV: REACH_ONLY,
  Criteria: BY_CRITERION, CriteriaId: BY_CRITERION, CriteriaType: ALL,
  Criterion: BY_CRITERION, CriterionId: BY_CRITERION, CriterionType: ALL,
  Ctr: ALL, Date: ALL, Device: NO_QUERIES, ExternalNetworkName: NO_QUERIES, Gender: NO_QUERIES, GoalsRoi: ALL,
  ImpressionReach: REACH_ONLY, Impressions: ALL, IncomeGrade: ALL,
  LocationOfPresenceId: NO_QUERIES, LocationOfPresenceName: NO_QUERIES,
  MatchedKeyword: QUERIES_ONLY, MatchType: ALL, MobilePlatform: NO_QUERIES, Month: ALL, Placement: ALL,
  Profit: ALL, PurchaseRevenue: ALL, PurchaseProfit: ALL, PurchaseGoalsRoi: ALL, Quarter: ALL,
  Query: QUERIES_ONLY, Revenue: ALL, RlAdjustmentId: CRITERIA_OR_CUSTOM, Sessions: NO_QUERIES, Slot: NO_QUERIES,
  TargetingCategory: ALL, TargetingLocationId: NO_QUERIES, TargetingLocationName: NO_QUERIES,
  VideoComplete: REACH_ONLY, VideoCompleteRate: REACH_ONLY, VideoFirstQuartile: REACH_ONLY,
  VideoFirstQuartileRate: REACH_ONLY, VideoMidpoint: REACH_ONLY, VideoMidpointRate: REACH_ONLY,
  VideoThirdQuartile: REACH_ONLY, VideoThirdQuartileRate: REACH_ONLY, VideoViews: REACH_ONLY,
  VideoViewsRate: REACH_ONLY,
  Week: ALL, WeightedCtr: ALL, WeightedImpressions: ALL, Year: ALL,
  Keyword: BY_CRITERION, AudienceTargetId: CRITERIA_OR_CUSTOM, DynamicTextAdTargetId: BY_CRITERION,
  SmartAdTargetId: CRITERIA_OR_CUSTOM, PurchaseGoals: ALL,
};

const fits = (type: ReportType, fields: readonly AnyField[]): boolean =>
  fields.every((f) => FIELD_REPORT_TYPES[f].includes(type));

const isField = (name: string): name is AnyField => Object.hasOwn(FIELD_REPORT_TYPES, name);

/**
 * The report type for a call that named none: the default, unless the requested fields rule
 * it out — then the general CUSTOM_REPORT, or the search-query report for Query.
 */
export function inferReportType(fields: readonly string[]): ReportType {
  const known = fields.filter(isField);
  const order: ReportType[] = ["CAMPAIGN_PERFORMANCE_REPORT", "CUSTOM_REPORT", "SEARCH_QUERY_PERFORMANCE_REPORT"];
  return order.find((type) => fits(type, known)) ?? order[0];
}

const PERIODS = ["Date", "Week", "Month", "Quarter", "Year"];
const CRITERION_GROUP = ["Criterion", "CriterionId", "CriterionType"];
const CRITERIA_GROUP = ["Criteria", "CriteriaId", "CriteriaType"];
const NOT_WITH_CLICK_TYPE = ["Impressions", "Ctr", "AvgImpressionPosition", "WeightedImpressions", "WeightedCtr", "AvgTrafficVolume"];

function whereAllowed(field: AnyField): string {
  const types = FIELD_REPORT_TYPES[field];
  if (!types.length) return `${field} — только в REACH_AND_FREQUENCY_PERFORMANCE_REPORT (медийные кампании), этот инструмент его не строит`;
  return `${field} — в ${types.join(", ")}`;
}

/** Why the Reports API would refuse these columns for this report type, or undefined. */
export function fieldProblem(type: ReportType, fields: readonly ReportField[]): string | undefined {
  const wrong = fields.filter((f) => !FIELD_REPORT_TYPES[f].includes(type));
  if (wrong.length) {
    const fit = REPORT_TYPES.filter((t) => fits(t, fields));
    return (
      `Для ${type} недопустимы поля: ${wrong.join(", ")}. ${wrong.map(whereAllowed).join("; ")}. ` +
      (fit.length
        ? `Все запрошенные поля допускает ${fit.join(", ")}.`
        : "Одного типа отчёта для всех запрошенных полей нет — разделить на два запроса.")
    );
  }
  const periods = fields.filter((f) => PERIODS.includes(f));
  if (periods.length > 1) {
    return `Поля ${periods.join(", ")} взаимоисключающие: в отчёте может быть только одна группировка по времени.`;
  }
  const criterion = fields.filter((f) => CRITERION_GROUP.includes(f));
  const criteria = fields.filter((f) => CRITERIA_GROUP.includes(f));
  if (criterion.length && criteria.length) {
    return (
      `Поля ${criteria.join(", ")} несовместимы с ${criterion.join(", ")}: это два набора одного и того же ` +
      "(Criteria* — прежние имена). Оставить один набор, лучше Criterion, CriterionId, CriterionType."
    );
  }
  if (fields.includes("ClickType")) {
    const clash = fields.filter((f) => NOT_WITH_CLICK_TYPE.includes(f));
    if (clash.length) return `ClickType несовместим с ${clash.join(", ")}: показы по местам клика не делятся. Убрать их или ClickType.`;
  }
  return undefined;
}

const SET = ["EQUALS", "IN", "NOT_EQUALS", "NOT_IN"];
const EQ_IN = ["EQUALS", "IN"];
const COMPARE = ["GREATER_THAN", "LESS_THAN"];
const COUNT = [...EQ_IN, ...COMPARE];
const TEXT = [
  ...SET, "STARTS_WITH_IGNORE_CASE", "STARTS_WITH_ANY_IGNORE_CASE", "DOES_NOT_START_WITH_IGNORE_CASE",
  "DOES_NOT_START_WITH_ALL_IGNORE_CASE",
];
const each = (fields: string[], operators: string[]) => fields.map((f) => [f, operators] as const);

/** Operators per filter field — the table in yandex.ru/dev/direct/doc/ru/filters (read 2026-11-12). */
const FILTER_OPERATORS_BY_FIELD: Readonly<Record<string, readonly string[]>> = Object.fromEntries([
  ...each(["AdNetworkType", "CampaignId", "CampaignType", "ClientLogin"], EQ_IN),
  ...each(
    [
      "AdFormat", "AdGroupId", "AdId", "Age", "AudienceTargetId", "CarrierType", "ClickType", "CriteriaType",
      "CriterionType", "Device", "DynamicTextAdTargetId", "ExternalNetworkName", "Gender", "IncomeGrade",
      "LocationOfPresenceId", "MatchType", "MobilePlatform", "Placement", "RlAdjustmentId", "Slot",
      "SmartAdTargetId", "TargetingCategory",
    ],
    SET,
  ),
  ...each(["TargetingLocationId", "Clicks", "Conversions"], COUNT),
  ...each(
    [
      "ImpressionReach", "Impressions", "AvgClickPosition", "AvgCpc", "AvgCpm", "AvgEffectiveBid",
      "AvgImpressionFrequency", "AvgImpressionPosition", "AvgPageviews", "AvgTrafficVolume", "BounceRate",
      "ConversionRate", "Cost", "CostPerConversion", "Ctr", "GoalsRoi", "Profit", "Revenue", "WeightedCtr",
      "WeightedImpressions",
    ],
    COMPARE,
  ),
  ...each(["Keyword", "MatchedKeyword", "Query"], TEXT),
  ["PurchaseGoals", ["IN"]],
]);

/** Columns the docs mark "–" for Filter.Field, with what to use instead. */
const NOT_FILTERABLE: Readonly<Record<string, string>> = {
  CampaignName: "найти id кампаний через list_campaigns и передать campaignIds",
  AdGroupName: "найти id групп через list_ad_groups и фильтровать по AdGroupId",
  CampaignUrlPath: "фильтровать по CampaignId",
  Date: "период задают dateFrom и dateTo",
  Week: "период задают dateFrom и dateTo",
  Month: "период задают dateFrom и dateTo",
  Quarter: "период задают dateFrom и dateTo",
  Year: "период задают dateFrom и dateTo",
  Criterion: "по тексту фразы фильтрует поле Keyword",
  CriterionId: "фильтровать по Keyword или AdGroupId",
  Criteria: "по тексту фразы фильтрует поле Keyword",
  CriteriaId: "фильтровать по Keyword или AdGroupId",
  LocationOfPresenceName: "фильтровать по LocationOfPresenceId (id регионов — get_regions)",
  TargetingLocationName: "фильтровать по TargetingLocationId (id регионов — get_regions)",
  Bounces: "фильтровать по BounceRate",
  Sessions: "отфильтровать строки по ответу",
};

const CONDITION_FILTERS = ["Keyword", "AudienceTargetId", "DynamicTextAdTargetId", "SmartAdTargetId"];
const FILTER_FIELDS = [...REPORT_FIELDS, ...FILTER_ONLY_FIELDS];

/** Filter.Field as the model wrote it → the API name (case, separators, aliases). */
export const resolveFilterField = enumResolver(FILTER_FIELDS, {
  CPC: "AvgCpc", CPM: "AvgCpm", CPA: "CostPerConversion", CR: "ConversionRate", Spend: "Cost", Spent: "Cost",
  ROI: "GoalsRoi", SearchQuery: "Query", SearchTerm: "Query", Phrase: "Keyword", Network: "AdNetworkType",
  DeviceType: "Device",
}) as (value: string) => string;

/**
 * Why the Reports API would refuse this Filter (code 4001 or 8000), or undefined.
 * `fields` are already resolved; campaignIds count as one more CampaignId filter.
 */
export function filterProblem(
  type: ReportType,
  filters: readonly { field: string; operator: string }[],
  hasCampaignIds: boolean,
): string | undefined {
  const seen = new Set<string>(hasCampaignIds ? ["CampaignId"] : []);
  for (const { field, operator } of filters) {
    if (NOT_FILTERABLE[field]) {
      return `По полю ${field} Reports не фильтрует (его можно только вывести колонкой): ${NOT_FILTERABLE[field]}.`;
    }
    if (!isField(field)) {
      const close = nearest(field, FILTER_FIELDS);
      return `В filters нет поля ${field}${close ? ` — возможно, ${close}` : ""}. Фильтровать можно по id, разрезам и метрикам отчёта (CampaignId, AdGroupId, Device, Clicks, Cost, Keyword, Query, …).`;
    }
    if (seen.has(field)) {
      return field === "CampaignId" && hasCampaignIds
        ? "CampaignId задан дважды — в campaignIds и в filters; Reports принимает одно условие на поле. Оставить что-то одно."
        : `Поле ${field} встречается в filters дважды, а Reports принимает одно условие на поле (диапазон «от и до» задать нельзя). Оставить одно условие, остальное отобрать по строкам ответа.`;
    }
    seen.add(field);
    if (!FIELD_REPORT_TYPES[field].includes(type)) {
      return `Фильтр по ${field} недопустим для ${type}: ${whereAllowed(field)}.`;
    }
    const operators = FILTER_OPERATORS_BY_FIELD[field];
    if (operators && !operators.includes(operator)) {
      return `Для поля ${field} допустимы операторы ${operators.join(", ")}, а не ${operator}.`;
    }
  }
  const conditions = filters.map((f) => f.field).filter((f) => CONDITION_FILTERS.includes(f));
  if (conditions.length > 1) {
    return `Фильтры ${conditions.join(", ")} взаимоисключающие: в одном запросе может быть только один из них.`;
  }
  return undefined;
}
