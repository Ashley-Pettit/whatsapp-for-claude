#!/usr/bin/env node
// Entry point for `npx whatsapp-for-claude`:
//   whatsapp-for-claude                       -> run the MCP server (what Claude starts)
//   whatsapp-for-claude login                 -> link your phone by QR code
//   whatsapp-for-claude login --phone 614...  -> link with an 8-character code instead
if (process.argv[2] === 'login') await import('./login.js');
else await import('./server.js');
