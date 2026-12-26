export interface AssistantApp {
  id: string;
  name: string;
  /** Opens the app with the details filled in, or its settings page. */
  open?: { label: string; href: string };
  copy: { label: string; text: string }[];
  steps: string[];
}

export function assistantApps(name: string, url: string): AssistantApp[] {
  const link = { label: 'Link', text: url };
  return [
    {
      id: 'claude',
      name: 'Claude',
      open: { label: 'Open Claude', href: 'https://claude.ai/customize/connectors' },
      copy: [link],
      steps: ['Copy the link and open Claude.', 'Choose Add, then Add custom connector.', 'Paste the link, then connect.'],
    },
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      open: { label: 'Open ChatGPT', href: 'https://chatgpt.com/plugins' },
      copy: [link],
      steps: [
        'Copy the link and open ChatGPT on the web.',
        'Press plus, then Add custom MCP server.',
        'Paste the link, choose OAuth, then create and install it.',
      ],
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      copy: [{ label: 'Command', text: `claude mcp add --transport http --scope user ${name} ${url}` }],
      steps: ['Run the command in your terminal.', 'In Claude Code, type /mcp and sign in.'],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      open: {
        label: 'Add to Cursor',
        href: `cursor://anysphere.cursor-deeplink/mcp/install?name=${name}&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`,
      },
      copy: [],
      steps: ['Add it to Cursor and confirm.', 'Sign in when it asks.'],
    },
    {
      id: 'vscode',
      name: 'VS Code',
      open: {
        label: 'Add to VS Code',
        href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name, type: 'http', url }))}`,
      },
      copy: [],
      steps: ['Add it to VS Code and choose Install.', 'Sign in when it asks.'],
    },
    {
      id: 'codex',
      name: 'Codex',
      copy: [
        { label: 'Add', text: `codex mcp add ${name} --url ${url}` },
        { label: 'Sign in', text: `codex mcp login ${name}` },
      ],
      steps: ['Run the first command in your terminal.', 'Run the second to sign in.'],
    },
    {
      id: 'other',
      name: 'Other apps',
      copy: [link, { label: 'Config', text: JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2) }],
      steps: ['Add the link in the app’s MCP or connector settings.', 'Use the config if it asks for a file.'],
    },
  ];
}

/** Matches the name an app registers with, such as "Claude Code (plaspool)". */
export function assistantIdFor(clientName: string): string {
  const name = clientName.toLowerCase();
  if (name.includes('claude code')) return 'claude-code';
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex')) return 'codex';
  if (name.includes('chatgpt') || name.includes('openai')) return 'chatgpt';
  if (name.includes('cursor')) return 'cursor';
  if (name.includes('visual studio code') || name.includes('vs code')) return 'vscode';
  return 'other';
}
