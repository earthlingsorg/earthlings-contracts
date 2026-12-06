// Conditions for adopting the text - document 20 ("Founding period"), part 2, sections 6 and 7.
// Pure functions, no chain, no database. Integer comparisons, no floating point:
//   "at least two thirds" -> for * 3 >= cast * 2
//   "at least 30 percent" -> participated * 100 >= base * 30
//
// Section 6: adopted if all of
//   1) "for" is at least 2/3 of the votes cast;
//   2) at least 100 confirmed participants took part;
//   3) at least 30% of confirmed participants on the day of the vote took part
//      (holders of a valid temporary document only).
// Section 7: 2) or 3) not met -> postponed by 3 months, at most twice.
//   After the second postponement 3) is lowered to 20%, 2) stays; otherwise not adopted.
//   Participation met but "for" below 2/3 -> not adopted (no postponement).
//
// The ballot has two options only, "for" and "against" (team decision 2026-12-06): there is no
// "abstain", so every counted ballot is a vote cast.

function outcome({ votesFor, votesAgainst, base, postponementsUsed = 0 }) {
  for (const [k, v] of Object.entries({ votesFor, votesAgainst, base, postponementsUsed })) {
    if (!Number.isInteger(v) || v < 0) throw new Error(`${k} must be a non-negative integer, got ${v}`);
  }
  const cast = votesFor + votesAgainst;
  const participated = cast;
  const sharePct = postponementsUsed >= 2 ? 20 : 30;
  const cond = {
    two_thirds: cast > 0 && votesFor * 3 >= cast * 2,
    at_least_100: participated >= 100,
    share: base > 0 && participated * 100 >= base * sharePct,
  };
  const participationOk = cond.at_least_100 && cond.share;
  let result, next;
  if (!participationOk) {
    if (postponementsUsed < 2) { result = "postponed"; next = `postponed by 3 months (${postponementsUsed + 1} of 2)`; }
    else { result = "not_adopted"; next = "not adopted: participation below the threshold after the second postponement; the period ends"; }
  } else if (cond.two_thirds) { result = "adopted"; next = "adopted"; }
  else { result = "not_adopted"; next = "not adopted: less than two thirds; the period ends"; }
  return {
    result, next, conditions: cond, share_threshold_pct: sharePct,
    votes_for: votesFor, votes_against: votesAgainst, votes_cast: cast, base,
    needed_for_two_thirds: Math.ceil((cast * 2) / 3),
    needed_participants_for_share: Math.ceil((base * sharePct) / 100),
    percent_for: cast ? +(100 * votesFor / cast).toFixed(2) : 0,
    percent_participation: base ? +(100 * participated / base).toFixed(2) : 0,
  };
}

module.exports = { outcome };
