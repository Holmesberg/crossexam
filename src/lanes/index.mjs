import { claudeLane } from './claude.mjs';
import { codexLane } from './codex.mjs';

export const createLanes = () => ({ claude: claudeLane(), codex: codexLane() });
export const otherLane = (lane) => (lane === 'claude' ? 'codex' : 'claude');
export const laneName = (lane) => (lane === 'claude' ? 'Claude' : lane === 'codex' ? 'Codex' : lane);
