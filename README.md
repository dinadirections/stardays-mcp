# Star Days MCP server

A simple habit tracker for ChatGPT and Claude. Say "star today" and a star lands on your calendar. Say "show my month" and an interactive calendar appears in the chat.

- Website: https://stardays.app
- Docs and example prompts: https://stardays.app/docs
- ChatGPT: https://chatgpt.com/plugins/plugin_asdk_app_6afa52ef9c3c81919fb84388c0e78141
- MCP endpoint: `https://mcp.stardays.app/mcp` (streamable HTTP, OAuth)
- MCP Registry: `app.stardays/star-days`

## What it does

One private calendar per person, at most one star per day. It stores only which days have a star: no habit names, goals, reminders, names or emails. Connecting takes one button and creates an anonymous account.

| Tool | What it does |
| --- | --- |
| `star_calendar_add` | Stars a day (today by default) |
| `star_calendar_remove` | Removes a day's star |
| `star_calendar_get_month` | Shows a month as an interactive calendar (MCP Apps widget) |
| `star_calendar_delete_all` | Permanently deletes your data, only after confirmation |

## How it's built

- Cloudflare Workers, D1 (stars and a 90-day anonymous usage log), KV (OAuth state)
- `@cloudflare/workers-oauth-provider` for OAuth 2.1 with PKCE and dynamic client registration
- `@modelcontextprotocol/server` and `@modelcontextprotocol/ext-apps` for the tools and the calendar widget

## Run it locally

    npm install
    npm run migrate:local
    npm run dev            # terminal 1
    npm test               # terminal 2: sign-in, tools, widget and deletion checks

## Privacy

See https://stardays.app/privacy. Questions: support@stardays.app

## License

MIT
