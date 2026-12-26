// The server's engine with one addition for the playtests: the running authority is left where the script, which
// starts the server in its own process, can stage a scene with it. Built into dist-playtest/ and handed to the server
// by ST_ENGINE; the shipped bundle (`npm run server:engine`) has nothing of it.
import { Authority } from '../../src/multiplayer/authority';

const step = Authority.prototype.step;
Authority.prototype.step = function (...args) { globalThis.playtestAuthority = this; return step.apply(this, args); };
export { createEngine } from '../../src/multiplayer/engine';
