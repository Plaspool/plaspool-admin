export interface AssistantApp {
  id: string;
  name: string;
  hint: string;
  /** Opens the app with the details already filled in, or its settings page. */
  open?: { label: string; href: string };
  steps: string[];
  snippets: { label: string; text: string }[];
}

export function assistantApps(name: string, url: string): AssistantApp[] {
  const config = JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2);
  const link = { label: 'Link', text: url };
  return [
    {
      id: 'claude',
      name: 'Claude',
      hint: 'Web, desktop and phone',
      open: { label: 'Open Claude settings', href: 'https://claude.ai/customize/connectors' },
      steps: ['Choose Add, then Add custom connector.', 'Paste the link and add it.', 'Press Connect and choose Allow.'],
      snippets: [link],
    },
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      hint: 'Set up on the web',
      open: { label: 'Open ChatGPT plugins', href: 'https://chatgpt.com/plugins' },
      steps: [
        'Press the plus button, then Add custom MCP server.',
        'Paste the link as the Server URL and pick OAuth.',
        'Choose Create as a plugin, install it, then choose Allow.',
      ],
      snippets: [link],
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      hint: 'Terminal',
      steps: ['Run the command in your terminal.', 'Open Claude Code, type /mcp and sign in.'],
      snippets: [{ label: 'Command', text: `claude mcp add --transport http --scope user ${name} ${url}` }],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      hint: 'One click',
      open: {
        label: 'Add to Cursor',
        href: `cursor://anysphere.cursor-deeplink/mcp/install?name=${name}&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`,
      },
      steps: ['Press the button and confirm in Cursor.', 'Sign in when it asks, then choose Allow.'],
      snippets: [{ label: 'Or add this to mcp.json', text: config }],
    },
    {
      id: 'vscode',
      name: 'VS Code',
      hint: 'One click',
      open: {
        label: 'Add to VS Code',
        href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name, type: 'http', url }))}`,
      },
      steps: ['Press the button and choose Install in VS Code.', 'Sign in when it asks, then choose Allow.'],
      snippets: [link],
    },
    {
      id: 'codex',
      name: 'Codex',
      hint: 'Terminal',
      steps: ['Run the first command.', 'Run the second to sign in, then choose Allow.'],
      snippets: [
        { label: 'Add it', text: `codex mcp add ${name} --url ${url}` },
        { label: 'Sign in', text: `codex mcp login ${name}` },
      ],
    },
    {
      id: 'other',
      name: 'Another app',
      hint: 'Anything that supports MCP',
      steps: ['Find MCP servers or connectors in its settings.', 'Add the link, or paste the config if it wants a file.'],
      snippets: [link, { label: 'Config', text: config }],
    },
  ];
}
