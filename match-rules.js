'use strict';
/**
 * Pure matching rules. A match needs BOTH people's filters to accept the other.
 * Filters: gender ('any'|'male'|'female'), region (legacy key), localOnly (same
 * country), countriesInclude / countriesExclude (ISO-2 lists), languages (ISO-639
 * list). A person whose country/language is unknown can never satisfy an
 * include-type filter (local, favourite countries, languages) but is not
 * removed by an exclude filter (we cannot know they are in that country).
 * Exclusion wins over inclusion when a country is in both lists.
 */
const list = (v, re) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).toUpperCase()).filter((x) => re.test(x)))].slice(0, 30) : []);

function normalizeFilters(f) {
  f = f || {};
  return {
    gender: ['any', 'male', 'female'].includes(f.genderFilter ?? f.gender) ? (f.genderFilter ?? f.gender) : 'any',
    region: typeof (f.regionFilter ?? f.region) === 'string' ? (f.regionFilter ?? f.region) : 'world',
    localOnly: (f.localOnly ?? false) === true,
    countriesInclude: list(f.countriesInclude, /^[A-Z]{2}$/),
    countriesExclude: list(f.countriesExclude, /^[A-Z]{2}$/),
    languages: list(f.languages, /^[A-Z]{2,3}$/).map((x) => x.toLowerCase()),
  };
}

/** Does person `p` (gender, region, country, language) satisfy `viewer`'s filters? `viewer` supplies its own country for localOnly. */
function accepts(filters, viewerCountry, p) {
  const f = filters;
  if (f.gender !== 'any' && p.gender !== f.gender) return false;
  if (f.region !== 'world' && p.region !== f.region) return false;
  const c = p.country ? String(p.country).toUpperCase() : null;
  const l = p.language ? String(p.language).toLowerCase() : null;
  if (c && f.countriesExclude.includes(c)) return false;
  if (f.localOnly && (!c || !viewerCountry || c !== String(viewerCountry).toUpperCase())) return false;
  if (f.countriesInclude.length && (!c || !f.countriesInclude.includes(c))) return false;
  if (f.languages.length && (!l || !f.languages.includes(l))) return false;
  return true;
}

function compatible(a, b) {
  if (a.blocks && a.blocks.has(b.sub)) return false;
  if (b.blocks && b.blocks.has(a.sub)) return false;
  return accepts(a.filters, a.country, b) && accepts(b.filters, b.country, a);
}

module.exports = { normalizeFilters, accepts, compatible };
