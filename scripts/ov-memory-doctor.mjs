#!/usr/bin/env node
import { runDoctor } from "./doctor.mjs";

const args = new Set(process.argv.slice(2));
const res = await runDoctor({ json: args.has("--json"), offline: args.has("--offline") });
process.exitCode = res.failures > 0 ? 1 : 0;
