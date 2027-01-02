const $ = selector => document.querySelector(selector);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const paths = {
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2",
  alert: "M12 3 1 21h22ZM12 9v5m0 3v.5",
  calendar: "M3 5h18v16H3zM7 3v4m10-4v4M3 10h18",
  check: "m4 12 5 5L20 6",
  play: "M6 4v16l13-8z",
};
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
const escape = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const note = text => text ? `<div class="note">${escape(text)}</div>` : "";
const heading = (title, row) => `<div class="row"><strong>${escape(title)}</strong>
  <small>#${escape(row.id)}</small><span class="status ${escape(row.status)}">${escape(row.status.replace("_", " "))}</span></div>`;

function kitchen(row) {
  const due = new Date(row.deliver_at);
  const when = due.toDateString() === new Date().toDateString() ? "" : due.toLocaleDateString("en-US") + " · ";
  const allergens = [...(row.allergies ?? []), row.other_allergies].filter(Boolean).join(", ");
  const total = row.order_items.reduce((sum, item) => sum + item.quantity * item.unit_price_usd, 0);
  const start = row.status === "received";
  const action = start || row.status === "preparing" ? `
    <button data-id="${escape(row.id)}" data-from="${row.status}" class="${start ? "" : "secondary"}">
      ${start ? icon("play") + "Start preparing" : icon("check") + "Mark delivered"}</button>` : "";
  return `${heading("Room " + (row.guests?.room_number ?? "—"), row)}
    <div class="meta">${icon("clock")} Deliver by ${when}${time.format(due)}</div>
    ${allergens ? `<div class="warning">${icon("alert")}Allergy: ${escape(allergens)}</div>` : ""}
    ${row.order_items.map(item => `<div class="dish"><span class="qty">${escape(item.quantity)} ×</span>
      <div>${escape(item.menu_items?.name ?? item.menu_item_id)}${note(item.note)}</div></div>`).join("")}
    <footer><span class="price">${money.format(total)}</span>${action}</footer>`;
}

function desk(row) {
  const arriving = ["held", "confirmed"].includes(row.status) && row.check_in <= data.today && data.today < row.check_out;
  // Only a guess: the staff can correct it, since some names put the family name first.
  const lastName = row.guest_name.trim().split(/\s+/).at(-1);
  return `${heading(row.guest_name, row)}
    <div class="meta">${escape(row.phone_number)}</div>
    <b>${escape(row.room_types?.name)}${row.room_number ? " · Room " + escape(row.room_number) : ""}</b>
    <div class="stay">${icon("calendar")}${day.format(new Date(row.check_in))} → ${day.format(new Date(row.check_out))}</div>
    ${note(row.special_requests)}
    <footer>${escape(row.nights)} night${row.nights === 1 ? "" : "s"} · ${escape(row.num_guests)} guest${row.num_guests === 1 ? "" : "s"}
      <span class="price">${money.format(row.total_usd)}</span></footer>
    ${arriving ? `<form data-id="${escape(row.id)}">
      <label>Room number<input name="room_number" inputmode="numeric" pattern="[0-9]{1,5}" title="Digits only" autocomplete="off" required></label>
      <label>Last name<input name="last_name" maxlength="80" autocomplete="off" value="${escape(lastName)}" required></label>
      <button>${icon("check")}Check in</button></form>` : ""}
    ${row.status === "checked_in" ? `<div class="leave"><button data-id="${escape(row.id)}" class="secondary">Check out</button></div>` : ""}`;
}

let data;
let timer;
let toastTimer;
let busy = false;
let online = false;
let revision = 0;
function render(previous) {
  if (!data) return;
  const query = $("input").value.trim().toLowerCase();
  for (const kind of ["orders", "bookings"]) {
    const list = $("#" + kind + " .list");
    if (!list.firstElementChild?.dataset.id) list.replaceChildren();
    const filter = $("#" + kind + " select").value.toLowerCase();
    const before = new Map(previous?.[kind].map(row => [row.id, JSON.stringify(row)]));
    const cards = new Map([...list.children].map(card => [card.dataset.id, card]));
    const active = row => !["delivered", "checked_in", "checked_out", "canceled"].includes(row.status);
    // Open work first, then the guests in the hotel, then everything that is over.
    const rank = row => active(row) ? 0 : row.status === "checked_in" ? 1 : 2;
    const rows = data[kind].filter(row => kind !== "orders" || row.order_items.length)
      .sort((a,b) => rank(a) - rank(b));
    const count = $("#" + kind + " .count");
    count.textContent = rows.filter(active).length;
    count.title = kind === "orders" ? "Open orders" : "Held and confirmed bookings";
    let index = 0;
    for (const row of rows) {
      if (filter && filter !== row.status) continue;
      const content = kind === "orders" ? kitchen(row) : desk(row);
      let card = cards.get(String(row.id));
      if (!card || card.source !== content) {
        card = document.createElement("article");
        card.dataset.id = row.id;
        card.source = content;
        card.innerHTML = content;
        if (previous && before.get(row.id) !== JSON.stringify(row)) card.classList.add("changed");
      }
      if (!card.textContent.toLowerCase().includes(query)) continue;
      if (list.children[index] !== card) list.insertBefore(card, list.children[index] ?? null);
      index++;
    }
    while (list.children.length > index) list.lastElementChild.remove();

    if (!index) list.innerHTML = `<div class="empty">${query || filter ? "No matching " : "No recent "}${kind}.</div>`;
  }
  document.querySelectorAll("button").forEach(button => button.disabled = busy || !online);
}

async function refresh() {
  clearTimeout(timer);
  const version = ++revision;
  try {
    const response = await fetch("/board/data", { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw Error();
    const next = await response.json();
    if (version !== revision) return;
    const previous = data;
    data = next;
    online = true;
    $("#mode").hidden = !data.demo;
    $("#date").textContent = new Date().toLocaleDateString("en-US", { dateStyle: "full" }) +
      "  ·  Updated " + new Date().toLocaleTimeString("en-US");
    render(previous);
  } catch {
    if (version !== revision) return;
    online = false;
    if (!data) document.querySelectorAll(".list").forEach(list => list.textContent = "Waiting for connection…");
    document.querySelectorAll("button").forEach(button => button.disabled = true);
  } finally {
    if (version === revision) {
      $("#state").textContent = online ? "Live" : "Offline";
      $("#state").className = online ? "live" : "offline";
      $("#error").hidden = online;
      $("#error").textContent = online ? "" : "Updates paused. Check the server and database connection. Retrying…";
      timer = setTimeout(refresh, 2000);
    }
  }
}

/** Sends one change, shows what happened, and refreshes the board. */
async function act(path, action, done, body) {
  if (busy || !online) return;
  busy = true;
  clearTimeout(timer);
  revision++;
  render();
  const what = path.includes("/bookings/") ? "Booking" : "Order";
  let message;
  try {
    const response = await fetch(path, {
      method: "POST", signal: AbortSignal.timeout(12000),
      headers: { "X-Board-Action": action, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (response.ok) message = done;
    else if (response.status === 409 && body) message = (await response.json()).error;
    else if (response.status === 409) message = `${what} already changed. Refreshing…`;
    else if (response.status === 400) message = "Enter a room number in digits and a last name.";
    else throw Error();
  } catch {
    message = `Could not verify the update. Check the ${what.toLowerCase()} before retrying.`;
  }
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => $("#toast").hidden = true, 4000);
  await refresh();
  busy = false;
  render();
}

$("#orders").addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { id, from } = button.dataset;
  act(`/board/orders/${id}/${from}`, "advance", `Order #${id} · ${from === "received" ? "Preparing" : "Delivered"}`);
});
$("#bookings").addEventListener("click", event => {
  const button = event.target.closest(".leave button");
  if (!button) return;
  const { id } = button.dataset;
  if (!confirm(`Check out booking #${id}? The guest can no longer order food by phone.`)) return;
  act(`/board/bookings/${id}/check-out`, "check-out", `Booking #${id} · Checked out`);
});
$("#bookings").addEventListener("submit", event => {
  event.preventDefault();
  const { id } = event.target.dataset;
  const body = Object.fromEntries(new FormData(event.target));
  act(`/board/bookings/${id}/check-in`, "check-in", `Booking #${id} · Checked in to room ${body.room_number}`, body);
});
$("input").addEventListener("input", () => render());
document.querySelectorAll("select").forEach(select => select.addEventListener("change", () => render()));
refresh();
