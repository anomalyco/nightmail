#!/usr/bin/env bash
# Starts the suites on dev's tip, unless they passed on it, are running on it, or failed on it twice: a flake gets one more
# try, and a real failure waits for the next commit (or for someone to start a run by hand).
#   env: GH_TOKEN, GITHUB_REPOSITORY
set -euo pipefail
repo="repos/$GITHUB_REPOSITORY"
sha=$(gh api "$repo/git/ref/heads/dev" --jq .object.sha)
[[ $sha =~ ^[0-9a-f]{40}$ ]]
runs=$(gh api "$repo/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=dev&head_sha=$sha&per_page=100" --jq '.workflow_runs[] | "\(.id) \(.status)"')
failures=0
while read -r id status; do
  [[ -n $id ]] || continue
  if [[ $status != completed ]]; then echo "Run $id is testing $sha."; exit 0; fi
  if gh api --paginate --slurp "$repo/actions/runs/$id/jobs?filter=latest&per_page=100" |
    jq -e '[.[].jobs[]] as $jobs | ["acceptance", "cls", "gateway", "support"] | all(. as $name | $jobs | any(.name == $name and .conclusion == "success"))' >/dev/null; then
    echo "The suites passed on $sha in run $id."; exit 0
  fi
  failures=$((failures + 1))
done <<< "$runs"
if (( failures >= 2 )); then echo "The suites failed on $sha $failures times. Waiting for the next commit."; exit 0; fi
gh workflow run ci.yml -R "$GITHUB_REPOSITORY" --ref dev
echo "Started the suites on $sha."
