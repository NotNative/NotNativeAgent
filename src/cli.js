#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { main } from './cli-main.js';

await main(process.argv.slice(2));
