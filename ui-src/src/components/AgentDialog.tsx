import { DEFAULT_PORT, PORT_RANGE } from '../../../src/protocol';
import { agentApiInstructions } from '../lib';
import { Modal } from './Modal';
import { CopyButton } from './CopyButton';

const MCP_JSON = `{
  "mcpServers": {
    "netbridge": { "command": "npx", "args": ["-y", "netbridge", "mcp"] }
  }
}`;

const MCP_TOOLS = [
  'list_requests',
  'list_hosts',
  'get_request',
  'get_call_tree',
  'resend_request',
  'clear_requests',
  'list_mocks / set_mock / delete_mock',
];

/** One copyable command or config block. */
function Snippet({ text }: { text: string }) {
  return (
    <div className="snippet">
      <pre>{text}</pre>
      <CopyButton text={text} />
    </div>
  );
}

/**
 * How to hand the capture to an AI agent: the MCP server, which the agent
 * drives itself, or a briefing on the HTTP API to paste into its chat.
 */
export function AgentDialog({ shared, onClose }: { shared?: boolean; onClose: () => void }) {
  const origin = window.location.origin;
  const port = window.location.port;

  return (
    <Modal label="connect an AI agent" className="agent-modal" onClose={onClose}>
        <h2>Connect an AI agent</h2>
        <p className="agent-lead">
          Give a coding agent (Claude Code, Cursor, …) the traffic captured here, so it can check what your server
          sent and received while it debugs.
        </p>

        <h3>MCP server: the agent reads the capture itself</h3>
        <div className="modal-label">Claude Code</div>
        <Snippet text="claude mcp add netbridge -- npx -y netbridge mcp" />
        <div className="modal-label">Other clients (Cursor, Claude Desktop, …): add to the MCP config</div>
        <Snippet text={MCP_JSON} />
        <div className="agent-note">
          Tools: {MCP_TOOLS.join(', ')}. It finds the running netbridge on ports {DEFAULT_PORT}–
          {DEFAULT_PORT + PORT_RANGE - 1}. With several running it takes the one started in the agent's directory; pin this
          one with <code>NETBRIDGE_PORT={port}</code> in its environment.
          {shared && (
            <>
              {' '}This one is shared: the MCP server needs its password in <code>NETBRIDGE_PASSWORD</code>, a tunnel to this machine, and can only read.
            </>
          )}
        </div>

        <h3>HTTP API: paste a briefing into the chat</h3>
        <div className="agent-note">
          For agents without MCP, or scripts: a short text with the endpoints of this collector, a curl example and
          how to read entries. After that the agent can fetch your traffic on its own.
        </div>
        <div className="modal-actions agent-api">
          <a href={`${origin}/api/requests`} target="_blank" rel="noreferrer">
            Open /api/requests ↗
          </a>
          <CopyButton className="modal-send" label="Copy briefing" text={() => agentApiInstructions(origin, shared)} />
        </div>

        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
    </Modal>
  );
}
