import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { YandexDirectClient } from "../client.js";
import { registerDuplicateTools } from "./duplicate.js";

type Row = Record<string, unknown>;
type Request = { service: string; method: string; params: Row; apiVersion?: string };
type Handler = (args: { campaignId: number; name: string }) => Promise<{ content: { text: string }[]; isError?: boolean }>;
const strategy = {
  Search: { BiddingStrategyType: "HIGHEST_POSITION", PlacementTypes: { SearchResults: "YES", ProductGallery: "NO", DynamicPlaces: "YES" } },
  Network: { BiddingStrategyType: "SERVING_OFF" },
};
const campaign = { Id: 10, Name: "Original", Type: "TEXT_CAMPAIGN", StartDate: "2099-01-01", TextCampaign: { BiddingStrategy: strategy } };
const group = { Id: 20, CampaignId: 10, Type: "TEXT_AD_GROUP", Name: "Москва", RegionIds: [1, -219] };
const child = { CampaignId: 10, AdGroupId: 20, State: "ON" };
const textAd = { ...child, Id: 30, Type: "TEXT_AD", TextAd: { Title: "Заголовок", Text: "Текст", Href: "https://example.org", Mobile: "NO" } };
const target = { Categories: { Exact: "YES", Narrow: "NO", Alternative: "NO", Accessory: "YES", Broader: "NO" },
  BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "NO", WithCompetitorsBrand: "NO" } };

function harness(override: (request: Request) => Row | undefined) {
  const calls: Request[] = [];
  let handler: Handler;
  const server = { registerTool(_name: string, _cfg: unknown, fn: Handler) { handler = fn; } };
  const client = {
    async call(service: string, method: string, params: Row, opts?: { apiVersion?: string }) {
      const request = { service, method, params, apiVersion: opts?.apiVersion };
      calls.push(request);
      const result = override(request);
      if (result) return result;
      if (method === "get") {
        if (service === "campaigns") return { Campaigns: [campaign] };
        if (service === "adgroups") return { AdGroups: [group] };
        if (service === "ads") return { Ads: [textAd] };
        return {};
      }
      if (method === "add" && service === "campaigns") return { AddResults: [{ Id: 110 }] };
      if (method === "add" && service === "adgroups") return { AddResults: [{ Id: 120 }] };
      if (method === "add" && service === "ads") return { AddResults: [{ Id: 130 }] };
      throw new Error(`unexpected ${service}.${method}`);
    },
  };
  // Only registration and JSON calls are needed; no network or access token.
  registerDuplicateTools(server as unknown as McpServer, client as unknown as YandexDirectClient);
  return { run: () => handler({ campaignId: 10, name: "Копия" }), calls };
}

test("duplicate_campaign follows LimitedBy, maps children by source id and preserves manual micros, targeting and pauses", async () => {
  const { run, calls } = harness(({ service, method, params }) => {
    if (service === "adgroups" && method === "get") {
      const { Offset } = params.Page as { Offset: number };
      return Offset === 0 ? { AdGroups: [group], LimitedBy: 7 } : { AdGroups: [{ ...group, Id: 21, Name: "Регионы" }] };
    }
    if (service === "adgroups" && method === "add") return { AddResults: [{ Id: 120 }, { Id: 121 }] };
    if (service === "keywords" && method === "get") {
      const { CampaignIds } = params.SelectionCriteria as { CampaignIds: number[] };
      return { Keywords: CampaignIds[0] === 10 ? [
        { ...child, Id: 40, Keyword: "---autotargeting", AutotargetingSettings: target, Bid: 1230000, AutotargetingSearchBidIsAuto: "NO" },
        { ...child, Id: 41, Keyword: "!лампа -торшер", State: "SUSPENDED", AdGroupId: 21, Bid: 4400000, UserParam1: "red" },
      ] : [{ CampaignId: 110, AdGroupId: 120, Keyword: "---autotargeting", Id: 140, State: "OFF" }] };
    }
    if (service === "keywords" && method === "update") return { UpdateResults: [{ Id: 140 }] };
    if (service === "keywordbids") return { SetResults: [{ KeywordId: 140 }] };
    if (service === "keywords" && method === "add") return { AddResults: [{ Id: 141 }] };
    if (method === "suspend") return { SuspendResults: [{ Id: 141 }] };
  });
  const res = await run();
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.deepEqual(calls.filter((r) => r.service === "adgroups" && r.method === "get").map((r) => r.params.Page), [{ Offset: 0, Limit: 1000 }, { Offset: 7, Limit: 1000 }]);
  const writes = calls.filter((r) => r.method !== "get");
  assert.deepEqual(writes.map((r) => `${r.service}.${r.method}`), ["campaigns.add", "adgroups.add", "keywords.update", "keywordbids.set", "keywords.add", "keywords.suspend", "ads.add"]);
  assert.deepEqual(writes[0].params, { Campaigns: [{ Name: "Копия", StartDate: "2099-01-01", TextCampaign: campaign.TextCampaign }] });
  assert.deepEqual(writes[1].params.AdGroups, ["Москва", "Регионы"].map((Name) => ({ Name, RegionIds: [1, -219], CampaignId: 110 })));
  assert.deepEqual(writes[2].params, { Keywords: [{ Id: 140, AutotargetingSettings: target }] });
  assert.deepEqual(writes[3].params, { KeywordBids: [{ KeywordId: 140, SearchBid: 1230000, AutotargetingSearchBidIsAuto: "NO" }] });
  assert.deepEqual(writes[4].params, { Keywords: [{ AdGroupId: 121, Keyword: "!лампа -торшер", UserParam1: "red", Bid: 4400000 }] });
  assert.deepEqual(writes[5].params, { SelectionCriteria: { Ids: [141] } });
  assert.deepEqual(writes[6].params, { Ads: [{ AdGroupId: 120, TextAd: textAd.TextAd }] });
  assert.deepEqual(JSON.parse(res.content[0].text).ids.Keywords, { 40: 140, 41: 141 });
});

test("duplicate_campaign remaps ЕПК assets, audience and grouped modifiers; preserves 64-bit ids and API warnings", async () => {
  const oldId = "1926766869946816190", newId = "1926766869946816191";
  const UnifiedAdGroup = { OfferRetargeting: "YES" };
  const option = { Option: "ADD_METRICA_TAG", Value: "YES" };
  const goal = { GoalId: 88, Value: 8900000 };
  const { run, calls } = harness(({ service, method }) => {
    if (method === "get") {
      if (service === "campaigns") return { Campaigns: [{ Id: 10, Type: "UNIFIED_CAMPAIGN", StartDate: "2000-01-01", ClientInfo: "Read-only", UnifiedCampaign: {
        Settings: [option, { Option: "SHARED_ACCOUNT_ENABLED", Value: "YES" }], TrackingParams: "utm_source=yandex", PriorityGoals: { Items: [goal] },
        BiddingStrategy: { ...strategy, Search: { BiddingStrategyType: "AVERAGE_CPA", AverageCpa: { GoalId: 88, AverageCpa: 14500000, BudgetType: "WEEKLY_BUDGET", WeeklySpendLimit: 7000000000, BidCeiling: null } } },
      } }] };
      if (service === "adgroups") return { AdGroups: [{ ...group, Type: "UNIFIED_AD_GROUP", UnifiedAdGroup }] };
      if (service === "ads") return { Ads: [{ ...child, Id: oldId, Type: "RESPONSIVE_AD", ResponsiveAd: {
        Titles: [{ Title: "A", Status: "ACCEPTED" }, { Title: "Б" }], Texts: [{ Text: "C" }], Href: "https://example.org",
        VideoExtensions: { Items: [{ CreativeId: 870, ThumbnailUrl: "preview" }] }, AdImages: { Items: [{ ImageHash: "hash" }] },
        AdExtensions: [{ AdExtensionId: 61, Type: "CALLOUT" }], PriceExtension: { Price: 9000000, OldPrice: null, PriceCurrency: "RUB", PriceQualifier: "NONE" },
      } }, { ...child, Id: 31, Type: "SHOPPING_AD", ShoppingAd: { FeedId: 66, GenerationScopes: ["OFFER"], TitleSources: { Items: ["name"] }, DefaultTexts: ["Товар"] } }] };
      if (service === "bidmodifiers") return { BidModifiers: [42, 43].map((Id) => ({ CampaignId: 10, Id, Level: "CAMPAIGN", Type: "REGIONAL_ADJUSTMENT", RegionalAdjustment: { BidModifier: 0, RegionId: Id, Enabled: "YES" } })) };
      if (service === "audiencetargets") return { AudienceTargets: [{ ...child, Id: 72, RetargetingListId: 82, StrategyPriority: "NORMAL" }] };
    }
    if (method === "add" && service === "ads") return { AddResults: [{ Id: newId, Warnings: [{ Code: 1, Message: "review" }] }, { Id: 131 }] };
    if (method === "add" && service === "bidmodifiers") return { AddResults: [{ Ids: [142, 143] }] };
    if (method === "add" && service === "audiencetargets") return { AddResults: [{ Id: 172 }] };
  });
  const res = await run();
  assert.equal(res.isError, undefined, res.content[0].text);
  const writes = calls.filter((r) => r.method === "add");
  assert.deepEqual(writes[0].params, { Campaigns: [{ Name: "Копия", StartDate: new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(new Date()), UnifiedCampaign: {
    Settings: [option], TrackingParams: "utm_source=yandex", PriorityGoals: { Items: [goal] }, BiddingStrategy: { ...strategy, Search: { BiddingStrategyType: "AVERAGE_CPA", AverageCpa: { GoalId: 88, AverageCpa: 14500000, WeeklySpendLimit: 7000000000 } } },
  } }] });
  assert.deepEqual(writes[1].params, { AdGroups: [{ CampaignId: 110, Name: group.Name, RegionIds: group.RegionIds, UnifiedAdGroup }] });
  assert.deepEqual(writes[2].params, { BidModifiers: [{ CampaignId: 110, RegionalAdjustments: [42, 43].map((RegionId) => ({ RegionId, BidModifier: 0 })) }] });
  assert.deepEqual(writes[3].params, { AudienceTargets: [{ AdGroupId: 120, RetargetingListId: 82, StrategyPriority: "NORMAL" }] });
  assert.ok(calls.filter((r) => r.service === "ads").every((r) => r.apiVersion === "v501"));
  assert.deepEqual(writes[4].params, { Ads: [{ AdGroupId: 120, ResponsiveAd: {
    Titles: ["A", "Б"], Texts: ["C"], Href: "https://example.org", VideoExtensionIds: [870], AdImageHashes: ["hash"], AdExtensionIds: [61],
    PriceExtension: { Price: 9000000, PriceCurrency: "RUB", PriceQualifier: "NONE" },
  } }, { AdGroupId: 120, ShoppingAd: { FeedId: 66, GenerationScopes: ["OFFER"], TitleSources: ["name"], DefaultTexts: ["Товар"] } }] });
  const out = JSON.parse(res.content[0].text);
  assert.deepEqual(out.AddResults, [{ Id: 110 }]);
  assert.equal(out.ids.Ads[oldId], newId);
  assert.match(res.content[0].text, /review/);
});

for (const [service, response] of [
  ["campaigns", { Campaigns: [{ ...campaign, Type: "SMART_CAMPAIGN" }] }],
  ["campaigns", { Campaigns: [{ ...campaign, TextCampaign: { PackageBiddingStrategy: { StrategyId: 3 } } }] }],
  ["adgroups", { AdGroups: [group], LimitedBy: 0 }],
  ["adgroups", { AdGroups: [{ ...group, Type: "SMART_AD_GROUP" }] }],
  ["ads", { Ads: [{ ...textAd, State: "SUSPENDED" }] }],
  ["ads", { Ads: [{ ...textAd, Type: "UNKNOWN" }] }],
  ["keywords", { Keywords: [{ ...child, Id: 4, Keyword: "orphan", AdGroupId: 999 }] }],
  ["keywords", { Keywords: [{ ...child, Id: 4, Keyword: "---autotargeting" }] }],
  ["bidmodifiers", { BidModifiers: [{ Id: 71, CampaignId: 10, Level: "CAMPAIGN", Type: "UNKNOWN" }] }],
] as const) {
  test(`duplicate_campaign refuses before writing: ${service} ${JSON.stringify(response)}`, async () => {
    const { run, calls } = harness((r) => r.service === service ? response : undefined);
    assert.equal((await run()).isError, true);
    assert.ok(calls.every((r) => r.method === "get"));
  });
}

test("duplicate_campaign reports successful siblings after an error and stops before adding children", async () => {
  const { run, calls } = harness(({ service, method }) => {
    if (service === "adgroups" && method === "get") return { AdGroups: [group, { ...group, Id: 21 }] };
    if (service === "adgroups" && method === "add") return { AddResults: [{ Errors: [{ Code: 123, Message: "invalid" }] }, { Id: 121 }] };
  });
  const res = await run();
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ID 110.*invalid/);
  assert.match(res.content[0].text, /"21":121/);
  assert.deepEqual(calls.filter((r) => r.method !== "get").map((r) => r.service), ["campaigns", "adgroups"]);
});

test("duplicate_campaign batches 1001 keywords and preserves progress after an ambiguous failure", async () => {
  let batch = 0;
  const { run, calls } = harness(({ service, method, params }) => {
    if (service !== "keywords") return;
    if (method === "get") {
      const { CampaignIds } = params.SelectionCriteria as { CampaignIds: number[] };
      if (CampaignIds[0] === 110) return {};
      const { Offset } = params.Page as { Offset: number };
      return { Keywords: Array.from({ length: Offset ? 1 : 1000 }, (_, i) => ({ ...child, Id: Offset + i + 1, Keyword: `k${Offset + i}` })), ...(!Offset && { LimitedBy: 1000 }) };
    }
    if (++batch === 2) throw new Error("timeout");
    return { AddResults: Array.from({ length: 1000 }, (_, i) => ({ Id: i + 5000 })) };
  });
  const res = await run();
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ID 110.*timeout/);
  assert.match(res.content[0].text, /"1000":5999/);
  assert.deepEqual(calls.filter((r) => r.service === "keywords" && r.method === "add").map((r) => (r.params.Keywords as Row[]).length), [1000, 1]);
  assert.ok(!calls.some((r) => r.service === "ads" && r.method === "add"));
});
