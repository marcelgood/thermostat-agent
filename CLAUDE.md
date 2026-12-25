# Notes for Claude

## Evals cost money

`npm run eval` calls the real model with the user's API key: all 26 cases × 5 runs is 130 calls. A day of prompt changes once added up to over 1,000 calls, against about 30 a day for the live agent.

- While working on a prompt change, run only the cases it affects, a few times each: `npm run eval overcast 3`.
- Run all the cases once, when the change is finished and before merging it. Repeat that only if the prompt, model or effort changed again, or to look into a case that failed.
- For a case whose answers vary, raise the runs for that case only: `npm run eval borderline-evening 10`.
- Changes that can't affect the request to the model (docs, comments, logging, the policy, deployment) need no eval. `npm test` checks the request's shape for free.
- Say in your summary what the evals used: each run ends with a `Usage:` line, and the report in `data/eval/` has the same numbers.
