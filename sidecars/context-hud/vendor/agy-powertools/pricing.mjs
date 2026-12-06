import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const SOURCE = 'https://aistudio.google.com/docs/pricing';
const verifiedAt = '2026-11-19';
// Official Standard API prices, USD per million tokens. Output includes thinking.
const baseline = [
  { model: 'gemini-4-carbon', input:2, cache:.1, output:10, until:'2026-12-01', next:{input:4,cache:.2,output:20} },
  { model: 'gemini-4-argon', input:2, cache:.1, output:10, until:'2026-12-01', next:{input:4,cache:.2,output:20} },
  { model: 'gemini-4-neon', input:3, cache:.15, output:15 },
  { model: 'gemini-4-hydrogen', input:1.5, cache:.075, output:7.5 }
].map(r=>({...r,source:SOURCE,verifiedAt}));
const PARTNER_SOURCE='https://cloud.google.com/model-garden/partner-models/pricing';
const partnerBaseline=[{model:'claude-opus-5-5',input:4,output:20,cache:.2,cacheWrite:5,cacheWriteTtl:'5m'},{model:'claude-sonnet-5-5',input:2,output:10,cache:.1,cacheWrite:2.5,cacheWriteTtl:'5m'}].map(r=>({...r,source:PARTNER_SOURCE,verifiedAt}));
export function modelKey(label) { return String(label||'').toLowerCase().replace(/\([^)]*\)/g,'').trim().replace(/\s+/g,'-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/,'$1-$2'); }
function pricingKey(request) {
  const raw = String(request?.model || '').trim();
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) return 'gemini-4-hydrogen';
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-4-neon';
    if (/argon/i.test(raw)) return 'gemini-4-argon';
    if (/carbon/i.test(raw)) return 'gemini-4-carbon';
    if (request?.role === 'execution') return 'gemini-4-hydrogen';
    return 'gemini-4-carbon';
  }
  return modelKey(raw);
}
export function resolveRate(rate, { pricingMode = 'promo', date } = {}) {
  if (!rate) return null;
  const day = date || new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard = hasScheduled ? rate.next : rate;
  const promoActive = Boolean(hasScheduled && day < rate.until);
  const active = pricingMode === 'standard' ? standard : (hasScheduled && day >= rate.until ? rate.next : rate);
  return { active, standard, promo: hasScheduled ? rate : null, hasScheduled, promoActive, until: rate.until || null };
}
export function estimateCost(request, rates, options = {}) {
  const key=pricingKey(request);
  const rate=rates.find(r=>key===r.model||key.startsWith(r.model+'-'));
  if (!rate) return null;
  const date=request.timestampMs ? new Date(request.timestampMs).toISOString().slice(0,10) : new Date().toISOString().slice(0,10);
  const pricingMode = options?.pricingMode === 'standard' ? 'standard' : 'promo';
  const resolved = resolveRate(rate, { pricingMode, date });
  const active = resolved?.active;
  if (!active) return null;
  return (request.inputTokens*active.input+request.cacheReadTokens*active.cache+request.outputTokens*active.output)/1e6;
}
export function createPricingStore(directory) {
  const path=join(directory,'pricing.json');
  const defaults=[...baseline,...partnerBaseline];
  const get=()=>{try{const data=JSON.parse(readFileSync(path,'utf8'));if(Array.isArray(data.rates))return {...data,rates:[...data.rates,...defaults.filter(r=>!data.rates.some(p=>p.model===r.model))]};}catch{}return{rates:defaults,checkedAt:verifiedAt,source:SOURCE,status:'snapshot'};};
  return {get};
}
