// Pump.fun 6H Paper Bot Sprint entry: early-momentum continuation on the bonding-curve replay.
import { runBot as launch } from './vendor/makefun-bot.ts';
import { createStrategy as buildBot, DEFAULT_PARAMS as tuned } from './strategy.ts';

await launch(buildBot(tuned));