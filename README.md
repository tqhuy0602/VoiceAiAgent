# Hotel Voice Agent

A phone hotline for 4–5 star hotels. Callers talk to an AI agent to order food, confirm or change
an order, and book a room, all in one call.

Built for Track 1 (The Voice AI Agent) of the
[Twilio Voice AI Hackathon](https://twilio.devpost.com/).

> **Status:** working end to end. The agent handles food ordering (create, check, change, cancel),
> room booking (check availability, hold, check, cancel, with optional Twilio SMS confirmation),
> live Twilio ConversationRelay phone calls (streaming replies, interruption tracking, Caller ID
> awareness, DTMF `0` and warm front-desk transfer), and a local Live Operations Board.

## Phone server (Twilio ConversationRelay)

Run `npm run voice` to start the Twilio voice server (defaults to `VOICE_PORT` or `PORT`, fallback
`3000`). It exposes four endpoints:

- `GET /health` — liveness check (`{ "ok": true, "service": "hotel-voice-agent" }`)
- `POST /voice` — returns ConversationRelay TwiML pointing to `WS /ws/conversation` and `POST /voice/handoff`
- `POST /voice/handoff` — handles post-session transfer TwiML (`<Dial>` to `FRONT_DESK_PHONE` if set, otherwise notes the request and hangs up)
- `WS /ws/conversation` — handles live ConversationRelay sessions

To connect a Twilio phone number:

1. Deploy the server (or expose it locally with a tunnel such as ngrok) and set `PUBLIC_URL` to its
   public `https://` origin.
2. In the Twilio Console, open your phone number's **Voice Configuration** and set **A call comes in**
   to Webhook `POST https://<PUBLIC_URL>/voice`.
3. Set `TWILIO_AUTH_TOKEN` to enforce `X-Twilio-Signature` validation on webhooks, plus
   `TWILIO_ACCOUNT_SID` and `TWILIO_PHONE_NUMBER` to send booking confirmation SMS.

Voice capabilities:

- **Dynamic STT hints:** loads available `menu_items` and `room_types` names (plus the hotel name)
  into the ConversationRelay `hints` attribute on each call, falling back cleanly if the database is unreachable.
- **Interruption tracking:** on `interrupt`, aborts the active response and records
  `utteranceUntilInterrupt` in conversation history so the agent knows what the caller actually heard.
- **Dead-air filler:** speaks a short filler phrase if a database tool call takes a moment, while
  streaming normal LLM tokens as they arrive.
- **Caller ID awareness:** reads `From` from `setup` so the agent can offer to use the caller's
  number for bookings and lookups instead of asking them to recite all digits.
- **DTMF `0` and warm transfer:** pressing `0` or triggering `transfer_call` ends the
  ConversationRelay session with JSON `handoffData` (reason, summary, guest/room context) and
  routes the call to `POST /voice/handoff`.
- **Webhook verification:** validates `X-Twilio-Signature` (HMAC-SHA1) on `POST /voice` and
  `POST /voice/handoff` whenever `TWILIO_AUTH_TOKEN` is set, returning `403` on invalid signatures.

Keep `npm run board` separate from this server. The Live Operations Board binds to loopback only,
displays guest contact information, and has no staff login — never expose it through the public
voice server or webhook tunnel.

## Live operations board

Run `npm run board:demo` and open [the demo](http://127.0.0.1:3211/board) for sample orders and
bookings. Changes stay in memory until the server restarts. No credentials are needed.

Run `npm run board` and open [the live board](http://127.0.0.1:3210/board) to use the same Supabase
database as the agent. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in `.env`. Apply
`supabase/schema.sql` first: it creates every table, and upgrades older ones.
Use `BOARD_PORT` to override the port.

- The browser polls two seconds after each response and highlights changed cards. Each column
  covers the latest 100 records by ID. Counts show open orders and held or confirmed bookings
  within that window, before search and filters. Delivery times use the browser's time zone.
- **Start preparing** and **Mark delivered** update real orders in live mode. Only orders still
  at the displayed stage can advance. Once preparation starts, the agent rejects changes and cancellations.
- **Check in** appears on a held or confirmed booking during its stay. The front desk enters the room number
  and last name. The guest can then call to order food, because `check_guest` finds them. A room that already
  has a guest is refused.
- **Check out** ends the stay. The guest can no longer order by phone, and the room is free again.
- The server binds to loopback only. It displays guest contact information and has no staff login.
  Keep it local and separate from any public Twilio webhook or tunnel.

## What the agent does

| Task | What it asks or checks | Result |
|---|---|---|
| Order food | Room number, name, dishes, quantities, allergies, delivery time | Order sent to the kitchen |
| Confirm the order | Reads back the order and total, then waits for a yes | Order number and estimated delivery time |
| Change, cancel or check an order | Finds the order and whether the kitchen has started it | Order updated, or the reason it cannot be |
| Book a room | Dates, number of guests, room type | Availability and price, room held, optional SMS sent |
| Reach a person | Caller asks, presses `0`, or the request is beyond the agent | Call transferred to front desk with a short summary |

## Example call

> **Guest:** Two beef noodle soups to room 1208, please.
>
> **Agent:** Two beef noodle soups. Does anyone have a food allergy?
>
> **Guest:** My wife is allergic to peanuts. Actually, make one of them chicken rice.
>
> **Agent:** One beef noodle soup and one chicken rice, with a peanut allergy note for the kitchen
> to check. That's about 30 minutes. Shall I place the order?
>
> **Guest:** Yes. And do you have a sea view room next weekend?

## Principles

- **Callers can change their mind.** They can interrupt or correct themselves, and the order stays right.
- **Nothing happens without a yes.** The agent reads the details back before it orders or books.
- **Allergies go to the kitchen.** The agent passes them on and never promises that a dish is safe.
- **No card numbers by phone.** Food is charged to the room, and a booking only holds the room.

## Build order

### 1. Food ordering (first)

- **Identify the guest:** room number and last name. Guests can only reach their own room's orders.
- **Take the order:** dishes, quantities, special requests, allergies and delivery time.
- **Confirm:** read back the dishes, total and delivery time. Place the order only after a yes, then
  give an order number.
- **After ordering:** check, change or cancel an order until the kitchen starts it.
- **Edge cases:** sold-out dishes, dishes that contain a caller's allergen, delivery times that are
  too soon, and callers who change their mind halfway.

### 2. Room booking

Check availability and price, hold a room, and send an SMS confirmation through Twilio when
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` are configured.

## First version

- One fictional hotel with sample data: about 10 dishes and 3 room types
- A live board that shows orders and bookings as the call happens
- English

Not included: payments, real hotel systems, other languages.

## Agent tools

The LLM does not touch the database. It asks for a tool, and `callTool` in `src/tools/index.ts` runs it.

| Tool | What it does |
|---|---|
| `get_menu` | Lists the dishes available now, with prices and allergens |
| `check_guest` | Checks the room number and last name (required for room service orders) |
| `create_order` | Returns a summary to read back, then saves the order after the caller says yes |
| `get_orders` | Lists this room's open food orders, or earlier ones on request, with statuses, totals and whether they can still be changed |
| `update_order` | Reads back changes and updates a `received` order in place (keeps the same order number) |
| `cancel_order` | Cancels an order that the kitchen has not started |
| `check_rooms` | Checks room availability, nightly rates and total price for a stay (works for any caller) |
| `create_booking` | Returns a booking summary, holds a room after a yes, and sends a booking SMS if Twilio is configured |
| `get_bookings` | Lists or inspects room bookings matching a phone number and the full name on the booking |
| `cancel_booking` | Reads the booking back, then cancels it after a yes (needs the booking number, phone number and full name) |
| `transfer_call` | Hands the call over to the front desk with a short reason and summary |

## Run it

Use Node.js 22.18 or later. Run `supabase/schema.sql` in Supabase SQL Editor to create the tables, a sample menu, guests and room types, and the database functions that the tools and the board call. Run it again whenever it changes. Copy `.env.example` to `.env` and fill it in, then:

```bash
npm install
npm run voice  # starts the Twilio ConversationRelay phone server on VOICE_PORT / PORT (default 3000)
npm run try    # plays a sample call without an LLM: exercises orders and bookings in Supabase, then cancels both
npm run chat   # talk to the agent by typing: orders and bookings are saved in Supabase for real
npm test       # needs no account
```

The agent uses Gemini 3.5 Flash Lite through the Gemini API, which has a free tier. Set `LLM_MODEL` in `.env` to use
another Gemini API model.

### Deploy

The included [`Dockerfile`](Dockerfile) packages the voice server on `node:22-alpine` and runs
`node src/twilio/server.ts` on port `3000` (honoring `PORT` or `VOICE_PORT`). Deploy it to Railway
(using [`railway.json`](railway.json), which configures the `/health` check), Render, or Fly.io,
set the environment variables from [`.env.example`](.env.example), and point your Twilio number's
Voice webhook at `POST https://<PUBLIC_URL>/voice`.

## Architecture

```mermaid
flowchart TB
  Caller["Caller"] <-->|voice| Twilio["Twilio number +<br/>Conversation Relay"]
  Twilio <-->|JSON over WebSocket| Agent
  subgraph Server["Our server"]
    Agent["Agent<br/>keeps the conversation"]
    Food["Food ordering<br/>create, check, change, cancel"]
    Rooms["Room booking<br/>availability, hold"]
    Contact["Contact<br/>call transfer, SMS"]
    Agent --> Food
    Agent --> Rooms
    Agent --> Contact
  end
  Agent <-->|text and tool calls| LLM["LLM<br/>Gemini 3.5 Flash Lite"]
  Food <--> DB[("Supabase<br/>menu, guests, orders, rooms, bookings")]
  Rooms <--> DB
  Contact -->|through Twilio| People["Guests and staff"]
  DB --> Board["Live board (local)"]
```

- **Twilio** listens and speaks. It turns speech into text, text into speech, and detects interruptions.
- **The LLM** (Gemini 3.5 Flash Lite) understands the caller and decides what to do. It never touches the database.
- **Our tools** do the work and enforce the rules, such as not placing an order before the caller answers.
- **The agent** does not depend on Twilio, so it can be tested by typing before any phone call.

### Messages between Twilio and the server

When a call arrives, Twilio sends an HTTP request to `/voice`, and the server answers with TwiML (XML)
that contains the WebSocket address. From then on, both sides exchange JSON messages.

| `type` | Direction | Meaning |
|---|---|---|
| `setup` | Twilio → server | Connected, with the call ID and the caller's number (`from`) |
| `prompt` | Twilio → server | What the caller said, as text |
| `interrupt` | Twilio → server | The caller cut in, with `utteranceUntilInterrupt` (the part of the reply they heard) |
| `dtmf` | Twilio → server | Keypad digit pressed (`0` transfers immediately to the front desk) |
| `error` | Twilio → server | Something went wrong in the session |
| `text` | Server → Twilio | Words to speak to the caller |
| `end` | Server → Twilio | End the session, optionally with `handoffData` to hand over to staff |

The caller finishes speaking:

```json
{ "type": "prompt", "voicePrompt": "Two beef noodle soups, please.", "lang": "en-US", "last": true }
```

The server passes `voicePrompt` to the LLM and streams the reply back in pieces, so that the caller hears
it sooner:

```json
{ "type": "text", "token": "Two beef noodle soups. ", "last": false }
```

```json
{ "type": "text", "token": "Any food allergies?", "last": true }
```

### Placing a food order

```mermaid
flowchart TB
  Ask["Caller says what they want"] --> Check["Check the guest, availability and allergies"]
  Check --> Read["Read back the dishes, total and delivery time"]
  Read --> Yes{"Caller agrees?"}
  Yes -->|changes their mind| Check
  Yes -->|yes| Save["Save the order in Supabase and give the order number"]
```

### Folders

| Folder | Purpose |
|---|---|
| `src/agent/` | Conversation and decisions |
| `src/tools/` | Actions such as ordering, booking, SMS, and call transfer |
| `src/twilio/` | Twilio ConversationRelay phone server |
| `src/board/` | Live operations board (local only) |
| `src/chat.ts` | Typed chat with the agent |
| `src/try-tools.ts` | A sample call that runs the tools without an LLM |
| `test/` | Tests |

## License

MIT. See [LICENSE](LICENSE).
