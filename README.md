# Hotel Voice Agent

A phone hotline for 4–5 star hotels. Callers talk to an AI agent to order food, confirm or change
an order, and book a room, all in one call.

Built for Track 1 (The Voice AI Agent) of the
[Twilio Voice AI Hackathon](https://twilio.devpost.com/).

> **Status:** planning. Nothing described here is built yet.

## What the agent does

| Task | What it asks or checks | Result |
|---|---|---|
| Order food | Room number, name, dishes, quantities, allergies, delivery time | Order sent to the kitchen |
| Confirm the order | Reads back the order and total, then waits for a yes | Order number and estimated delivery time |
| Change, cancel or check an order | Finds the order and whether the kitchen has started it | Order updated, or the reason it cannot be |
| Book a room | Dates, number of guests, room type | Availability and price, room held, SMS confirmation |
| Reach a person | The caller asks, or the request is beyond the agent | Call transferred with a short summary |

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

### 2. Room booking (later)

Check availability and price, hold a room, and send an SMS confirmation.

## First version

- One fictional hotel with sample data: about 10 dishes and 3 room types
- A live board that shows orders and bookings as the call happens
- English

Not included: payments, real hotel systems, other languages.

## Planned design

```mermaid
flowchart LR
  Caller <-->|phone call| Twilio["Twilio number +<br/>Conversation Relay"]
  Twilio <-->|text| Agent["Voice agent"]
  Agent <--> LLM["AI model"]
  Agent <--> Tools["Orders, bookings,<br/>SMS, transfer"]
  Tools --> Board["Live board"]
```

| Folder | Purpose |
|---|---|
| `src/agent/` | Conversation and decisions |
| `src/tools/` | Actions such as ordering and booking |
| `src/twilio/` | Phone connection |
| `test/` | Tests |
