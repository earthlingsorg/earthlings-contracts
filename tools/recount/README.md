# Independent recount of the founding vote

Document 20 of the Earthlings project ("Founding period") says that anyone can recount the result
of the founding vote without trusting the team. This tool does that from public data only:

- **the chain** - who held a valid temporary document at the snapshot block, from the contract's
  `Transfer` events, each holder checked with `balanceOf` at that block;
- **the ballots** - from the Snapshot hub; each ballot's signed envelope is fetched from IPFS and its
  signature is checked here, not taken on trust from the hub.

It reads nothing from the project's servers, databases or logs.

## Run

Node.js 18 or newer. From the repository root: `npm install` (once), then

```bash
node tools/recount/recount.js \
  --rpc <Polygon node URL that serves historical state> \
  --contract 0x8B951403Aade0Ffd0647db058C00987538C6208f \
  --proposal <Snapshot proposal id> \
  [--postponements 0] [--out recount.json]
```

- `--postponements` - how many times the vote has already been postponed (section 7: after the second
  postponement the participation threshold is 20% instead of 30%).
- `--choice-for 1 --choice-against 2` - the ballot options as numbered on Snapshot (defaults). The
  ballot has two options only, "for" and "against".
- `--from-block N` - first block to scan; by default the contract's deployment block is found by itself.
- `--ballots file.json` instead of `--proposal` - ballots from a file of the same shape (used in tests
  and rehearsals).

The node must serve **historical state** (an archive node): the snapshot block is days old when the
vote is counted. A node that does not serve it makes the tool stop with an error, not count zero.

## What is counted

A ballot counts only if all of these hold, otherwise the report says why it was rejected:

1. the signed envelope recovers the voter's address;
2. it is for this proposal and this Snapshot space;
3. the choice in the signed message is the one the hub reports;
4. it was signed inside the voting period;
5. the voter held a temporary document at the snapshot block (one who exited after the snapshot still
   votes; one who received a document after it does not);
6. the choice is "for" or "against".

Of several ballots from one address the latest counts, as on Snapshot.

The result follows document 20, part 2, sections 6 and 7 (`rules20.js`): adopted if "for" is at least
two thirds of the votes cast, at least 100 participants took part, and at least 30% of the holders at
the snapshot took part; if participation is short - postponed by 3 months, at most twice.

## Report and exit code

The report (JSON) gives the number of holders at the snapshot, every rejected ballot by reason, the
ballots that could not be verified, and the outcome with the numbers it rests on.

- exit code `0` - the recount is complete;
- exit code `2` - **incomplete**: an envelope could not be fetched or verified (for example an IPFS
  gateway timed out, or a contract wallet signed), or the holder list does not match `balanceOf`. Such
  ballots are listed, not silently dropped; run again or use another `--ipfs` gateway;
- exit code `1` - error (wrong chain, bad arguments, node unavailable).

## Tests

`npx hardhat test test/recount.test.js` - the real contract on a local chain, Snapshot-style signed
ballots, and a ballot box with deliberate violations that the recount has to reject by itself.
