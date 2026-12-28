import { callCodex, cancelCodex, findCodex, reviseChunkWithCodex, testCodex, withCodexSession } from "./codex";
import { callClaudeCode, cancelClaudeCode, findClaudeCode, reviseChunkWithClaudeCode, testClaudeCode, withClaudeCodeSession } from "./claude-code";

export const cli = {
	codex: { call: callCodex, session: withCodexSession, revise: reviseChunkWithCodex, find: findCodex, test: testCodex, cancel: cancelCodex },
	"claude-code": { call: callClaudeCode, session: withClaudeCodeSession, revise: reviseChunkWithClaudeCode, find: findClaudeCode, test: testClaudeCode, cancel: cancelClaudeCode },
};
