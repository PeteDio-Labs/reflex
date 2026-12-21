#!/usr/bin/env bash
# Fetches each case's diff at the head Codex read (base...head), then writes the cases file cli.ts reads.
# Usage: fetch-cases.sh round-one-cases.json workdir     Needs gh and bun. Holds no Codex text.
set -euo pipefail
cases=${1:?cases json}; work=${2:?workdir}; mkdir -p "$work"
n=0
for row in $(bun -e 'for (const c of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))) console.log([c.id,c.repo,c.pr,c.head].join(","))' "$cases"); do
  IFS=, read -r id repo pr head <<<"$row"
  base=$(gh api "repos/PeteDio-Labs/$repo/pulls/$pr" --jq .base.sha)
  gh api -H "Accept: application/vnd.github.v3.diff" "repos/PeteDio-Labs/$repo/compare/$base...$head" > "$work/$id.diff"
  [ -s "$work/$id.diff" ] || { echo "empty diff for $id" >&2; exit 1; }
  n=$((n+1))
done
bun -e 'const w=process.argv[2];const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).map((x)=>({id:x.id,title:x.title,diff:`${w}/${x.id}.diff`}));require("fs").writeFileSync(`${w}/cases.json`,JSON.stringify(c))' "$cases" "$work"
echo "fetched $n diffs into $work"
