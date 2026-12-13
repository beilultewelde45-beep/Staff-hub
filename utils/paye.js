/** Calculate monthly PAYE from configurable cumulative Uganda resident tax bands. */
export function validatePayeBands(bands) {
  if (!Array.isArray(bands) || bands.length === 0) throw new TypeError('At least one PAYE band is required.');
  const ordered = bands.map((band) => {
    const blank = (v) => typeof v === 'string' && v.trim() === '';
    const from = Number(band?.from);
    const rate = Number(band?.rate);
    const base = Number(band?.base);
    const to = band?.to === null || band?.to === undefined || blank(band.to) ? null : Number(band.to);
    if (blank(band?.from) || blank(band?.rate) || blank(band?.base)
      || !Number.isFinite(from) || from < 0
      || !Number.isFinite(rate) || rate < 0 || rate > 1
      || !Number.isFinite(base) || base < 0
      || (to !== null && (!Number.isFinite(to) || to <= from))) {
      throw new TypeError('PAYE bands need valid non-negative limits, rates and base tax.');
    }
    return { from, to, rate, base };
  }).sort((a, b) => a.from - b.from);

  if (ordered[0].from !== 0) throw new TypeError('PAYE bands must start at UGX 0.');
  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i];
    const next = ordered[i + 1];
    if (!next && current.to !== null) throw new TypeError('The final PAYE band must have no upper limit.');
    if (next && (current.to === null || current.to !== next.from)) {
      throw new TypeError(current.to === null
        ? 'Only the final PAYE band may have no upper limit.'
        : current.to < next.from ? 'PAYE bands contain a gap.' : 'PAYE bands overlap.');
    }
  }
  return ordered;
}

export function calculatePaye(chargeableIncome, bands) {
  if (!Number.isFinite(chargeableIncome) || chargeableIncome < 0) throw new TypeError('Chargeable income must be a non-negative number.');
  const ordered = validatePayeBands(bands);
  const band = ordered.find((b) => chargeableIncome >= b.from && (b.to === null || chargeableIncome < b.to));
  if (!band) throw new TypeError('Chargeable income does not fall in a configured PAYE band.');
  const amount = Math.round(band.base + Math.max(0, chargeableIncome - band.from) * band.rate);
  return Math.max(0, amount);
}

export const payeUtils = { calculatePaye, validatePayeBands };
