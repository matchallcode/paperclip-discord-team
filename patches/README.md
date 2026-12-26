# Discord Gateway teardown

The pnpm patch adapts the connection lifecycle changes in [Paperclip's v2026.1221.0 patch for @discordjs/ws 1.2.3](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/patches/%40discordjs__ws%401.2.3.patch) to the 2.0.4 main entry points used by the bridge. The SDK keeps its numeric close codes. We do not use the optional worker strategy.

The unpatched SDK can detach the last WebSocket error listener during a pending TLS handshake. A late reset terminates the whole multi-bot process. The patch tracks the connection generation, serializes teardown, and retains the listener until the transport closes. The Gateway still reports genuine errors and retries live connections.

Deploy the patched dependency with `pnpm install --frozen-lockfile`. Copying only the compiled bridge does not update the SDK. Remove the patch when `node --test tests/gateway-handshake.test.mjs` passes on an unpatched release and the existing Gateway recovery tests pass.

## Paperclip copyright notice

MIT License

Copyright (c) 2025 Paperclip AI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
