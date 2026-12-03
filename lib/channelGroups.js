/**
 * Lucira channel grouping — the marketing team's own channel buckets
 * ("Channel Grouping logic" sheet, Nov 2026), used as a breakdown on the
 * Journey Analytics funnel next to GA4's default channel group.
 *
 * Each GA4 row of (session source, medium, campaign, default channel group)
 * is put in the FIRST group whose rule matches, in sheet priority order.
 * Every "contains" is case-insensitive. Anything no rule claims lands in
 * UNMATCHED, so the groups always add up to all traffic.
 *
 * Where the sheet and the live UTMs differ, the rules follow the live UTMs
 * (checked against GA4 property 478308692, Oct–Nov 2026):
 *  - Campaign names carry the funnel stage as a token (online_tof_…,
 *    OW-MOF-…, online_bof_…), not the sheet's "DRT-TOF-Search" text, so the
 *    stage is read from tof / mof / bof in the campaign (the sheet's own
 *    "utm" column).
 *  - Meta ads use medium cpc AND paid, and source facebook / fb / ig, so the
 *    Social rules don't require a medium.
 *  - Criteo MOF also runs on medium cpc (online_mof-bof_…), so Criteo is split
 *    by the campaign stage, not the medium.
 *  - RTB comes in as rtbcom / retargeting (campaign has no stage token).
 *  - Google Display runs on medium cpc with "display" in the campaign.
 *  - "Google Youtube" has no rule in the sheet; it is matched on "youtube" in
 *    the source or campaign.
 */

// GA4 dimensions the rules read, in the order classifyChannelGroup expects.
const CHANNEL_GROUP_DIMS = ['sessionSource', 'sessionMedium', 'sessionCampaignName', 'sessionDefaultChannelGroup'];

const UNMATCHED = 'Unmatched';

const has = (value, ...needles) => needles.some((n) => value.includes(n));
const stage = (c, token) => c.includes(token) && !c.includes('post');

const isGoogleAds = (r) => r.s.includes('google') && has(r.m, 'cpc', 'ppc', 'paid', 'display');
const isMeta = (r) => r.s.includes('facebook') || ['fb', 'ig', 'instagram', 'meta'].includes(r.s);
const isBroadcast = (r) => r.s.includes('broadcast');
const isTrigger = (r) => r.s.includes('trigger');

// Sheet priority order. `rule` is the plain-English version shown on the page.
const CHANNEL_GROUPS = [
  {
    name: 'Organic TOF',
    rule: 'GA4 natural search detection (Organic Search channel)',
    test: (r) => r.ch === 'organic search',
  },
  {
    name: 'Google Performance Max TOF',
    rule: 'source google · medium cpc · campaign contains pmax / performancemax',
    test: (r) => isGoogleAds(r) && has(r.c, 'pmax', 'performancemax', 'performance max', 'performance-max'),
  },
  {
    name: 'Google Shopping TOF',
    rule: 'source google · medium cpc · campaign contains tof and shopping',
    test: (r) => isGoogleAds(r) && r.c.includes('tof') && r.c.includes('shopping'),
  },
  {
    name: 'Google Search TOF',
    rule: 'source google · medium cpc · campaign contains tof and search',
    test: (r) => isGoogleAds(r) && r.c.includes('tof') && r.c.includes('search'),
  },
  {
    name: 'Social TOF',
    rule: 'source facebook / fb / ig · campaign contains tof, not "post"',
    test: (r) => isMeta(r) && stage(r.c, 'tof'),
  },
  {
    name: 'RTB MOF',
    rule: 'source contains rtb (rtbcom / retargeting)',
    test: (r) => r.s.includes('rtb'),
  },
  {
    name: 'Criteo TOF',
    rule: 'source criteo · campaign contains tof',
    test: (r) => r.s.includes('criteo') && r.c.includes('tof'),
  },
  {
    name: 'Criteo MOF',
    rule: 'source criteo · medium display or campaign contains mof',
    test: (r) => r.s.includes('criteo') && (r.m.includes('display') || r.c.includes('mof')),
  },
  {
    name: 'Social MOF',
    rule: 'source facebook / fb / ig · campaign contains mof, not "post"',
    test: (r) => isMeta(r) && stage(r.c, 'mof'),
  },
  {
    name: 'Google Display MOF',
    rule: 'source google · medium display, or medium cpc with display in the campaign',
    test: (r) => r.s.includes('google') && (r.m.includes('display') || (isGoogleAds(r) && r.c.includes('display'))),
  },
  {
    name: 'Broadcast WhatsApp MOF',
    rule: 'source broadcast · medium whatsapp',
    test: (r) => isBroadcast(r) && r.m.includes('whatsapp'),
  },
  {
    name: 'Broadcast SMS MOF',
    rule: 'source broadcast · medium sms',
    test: (r) => isBroadcast(r) && r.m.includes('sms'),
  },
  {
    name: 'Broadcast Email MOF',
    rule: 'source broadcast · medium contains mail',
    test: (r) => isBroadcast(r) && r.m.includes('mail'),
  },
  {
    name: 'Broadcast Push MOF',
    rule: 'source broadcast · medium push',
    test: (r) => isBroadcast(r) && r.m.includes('push'),
  },
  {
    name: 'Direct MOF',
    rule: 'no referrer, first page of the visit — (direct) / (none)',
    test: (r) => r.ch === 'direct' || (r.s === '(direct)' && r.m === '(none)'),
  },
  {
    name: 'Search BOF',
    rule: 'source google · medium cpc · campaign contains bof and search',
    test: (r) => isGoogleAds(r) && r.c.includes('bof') && r.c.includes('search'),
  },
  {
    name: 'Social BOF',
    rule: 'source facebook / fb / ig · campaign contains bof, not "post"',
    test: (r) => isMeta(r) && stage(r.c, 'bof'),
  },
  {
    name: 'Affiliate TOF',
    rule: 'source contains affiliate / icubeswire, or medium affiliate',
    test: (r) => has(r.s, 'affiliate', 'icubeswire') || r.m.includes('affiliate'),
  },
  {
    name: 'Trigger WhatsApp BOF',
    rule: 'source trigger · medium whatsapp',
    test: (r) => isTrigger(r) && r.m.includes('whatsapp'),
  },
  {
    name: 'Trigger Email BOF',
    rule: 'source trigger · medium contains mail',
    test: (r) => isTrigger(r) && r.m.includes('mail'),
  },
  {
    name: 'Trigger SMS BOF',
    rule: 'source trigger · medium sms',
    test: (r) => isTrigger(r) && r.m.includes('sms'),
  },
  {
    name: 'Trigger Push BOF',
    rule: 'source trigger · medium push',
    test: (r) => isTrigger(r) && r.m.includes('push'),
  },
  {
    name: 'Google Youtube',
    rule: 'source or campaign contains youtube (no rule in the sheet — assumed)',
    test: (r) => r.s.includes('youtube') || r.c.includes('youtube'),
  },
  {
    name: 'Video TOF',
    rule: 'campaign contains video',
    test: (r) => r.c.includes('video'),
  },
];

const RULES = Object.fromEntries([
  ...CHANNEL_GROUPS.map((g) => [g.name, g.rule]),
  [UNMATCHED, 'No rule above matched — see the top campaigns for what to add'],
]);
const GROUP_NAMES = [...CHANNEL_GROUPS.map((g) => g.name), UNMATCHED];

/** [source, medium, campaign, defaultChannelGroup] -> group name */
function classifyChannelGroup([source = '', medium = '', campaign = '', channel = '']) {
  const r = {
    s: String(source).trim().toLowerCase(),
    m: String(medium).trim().toLowerCase(),
    c: String(campaign).trim().toLowerCase(),
    ch: String(channel).trim().toLowerCase(),
  };
  return CHANNEL_GROUPS.find((g) => g.test(r))?.name || UNMATCHED;
}

module.exports = { CHANNEL_GROUP_DIMS, CHANNEL_GROUPS, GROUP_NAMES, RULES, UNMATCHED, classifyChannelGroup };
