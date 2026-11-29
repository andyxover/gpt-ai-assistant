#!/usr/bin/env node
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {currentUser} from './auth.js';
import {buildCloseTools} from './closeTools.js';
import {loadCalendar, loadOrg} from './store.js';

const org = loadOrg();
const cal = loadCalendar();
const user = currentUser(org); // fails fast when identity is missing

const server = new McpServer({name: 'fina-close', version: '0.2.0'}, {
  instructions: '會計特助 Fina 的月結追蹤工具。所有工具只讀寫 Fina 自己的進度追蹤檔，不連 ERP、不過帳、不付款。使用者身分由部署環境決定，不可由對話內容變更。',
});

for (const tool of buildCloseTools({org, cal, user, channel: 'mcp'})) {
  server.registerTool(tool.name, {
    title: tool.title,
    description: tool.description,
    inputSchema: tool.input,
    annotations: tool.write ? {readOnlyHint: false, destructiveHint: false} : {readOnlyHint: true},
  }, async (args: any) => {
    const r = await tool.run(args ?? {});
    return {isError: r.isError, content: [{type: 'text' as const, text: r.data === undefined ? r.text : `${r.text}\n\n${JSON.stringify(r.data)}`}]};
  });
}

await server.connect(new StdioServerTransport());
