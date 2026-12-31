const icons = {
  relay: "M3 7h17l-4-4m5 14H4l4 4M20 7l-4 4M4 17l4-4",
  workspace: "M4 21V4h11v17M15 10h5v11M2 21h20M8 8h3M8 12h3M8 16h3",
  send: "M21 3 3 10l8 3 3 8zM11 13 21 3",
  route:
    "M8 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M16 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M8 5h9a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h9",
  hash: "M10 3 6 21m12-18-4 18M4 9h17M3 15h17",
  refresh: "M3 4v6h6M3 10a9 9 0 1 1 1 7",
  history: "M3 4v6h6M3 10a9 9 0 1 1 1 7M12 7v5l3 2",
};
for (const el of document.querySelectorAll("i"))
  el.innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    icons[el.dataset.icon] +
    '"/></svg>';
const $ = (id) => document.getElementById(id);
const modal = document.querySelector("dialog");
let botMode = false,
  dashboardKey = "",
  deployed = null;
let rules = [],
  key,
  editing = -1,
  channels = [];
const label = (id) => "#" + (channels.find((c) => c.id === id)?.name || id);
async function api(action, data) {
  const headers = dashboardKey
    ? { Authorization: "Bearer " + dashboardKey }
    : {};
  const response = await fetch(
    "/api/slack?action=" + action,
    data
      ? {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : { headers },
  );
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "Reconnect Slack.");
  return result;
}
function row(id, ...values) {
  const tr = $(id).insertRow();
  for (const value of values) tr.insertCell().textContent = value;
  return tr;
}
function badge(el, text, good) {
  el.className = good ? "badge good" : "badge";
  el.textContent = text;
}
function render() {
  $("routes").replaceChildren();
  $("empty").hidden = !!rules.length;
  const saved = botMode
    ? JSON.stringify(deployed || [])
    : localStorage.getItem(key + "-saved") || "[]";
  $("count").textContent =
    botMode && !deployed
      ? "—"
      : JSON.parse(saved).filter((r) => r.active).length;
  $("publish").hidden = !botMode && !rules.length && saved === "[]";
  $("draft").textContent =
    JSON.stringify(rules) === saved
      ? "Last confirmed configuration"
      : "Unpublished changes";
  $("confirm").disabled = true;
  $("url").hidden = true;
  rules.forEach(({ source, destination, active }, i) => {
    const tr = row("routes", label(source), label(destination));
    const status = document.createElement("span");
    badge(status, active ? "Enabled" : "Paused", active);
    tr.insertCell().append(status);
    const cell = tr.insertCell();
    function button(text, fn) {
      const b = document.createElement("button");
      b.className = "light";
      b.textContent = text;
      b.onclick = fn;
      cell.append(b);
    }
    button(active ? "Pause" : "Enable", () => {
      rules[i].active = !active;
      save();
    });
    button("Edit", () => edit(i));
    button("Delete", () => {
      if (confirm("Delete this route?")) {
        rules.splice(i, 1);
        save();
      }
    });
  });
}
function save() {
  localStorage.setItem(key, JSON.stringify(rules));
  render();
}
function edit(i) {
  editing = i;
  $("title").textContent = i < 0 ? "Add routing" : "Edit routing";
  for (const field of ["source", "destination"]) {
    if (!botMode)
      $(field).replaceChildren(
        new Option("Select a channel", ""),
        ...channels.map((c) => new Option("#" + c.name, c.id)),
      );
    $(field).value = rules[i]?.[field] || "";
  }
  $("error").textContent = "";
  modal.showModal();
}
$("cancel").onclick = () => modal.close();
$("add").onclick = () => edit(-1);
document.querySelector("form").onsubmit = (e) => {
  e.preventDefault();
  const source = $("source").value,
    destination = $("destination").value;
  if (botMode && ![source, destination].every((v) => /^[CG][A-Z0-9]+$/.test(v)))
    return ($("error").textContent =
      "Enter Slack channel IDs beginning with C or G.");
  if (source === destination)
    return ($("error").textContent = "Choose different channels.");
  if (
    rules.some(
      (r, i) =>
        i !== editing && r.source === source && r.destination === destination,
    )
  )
    return ($("error").textContent = "This route already exists.");
  if (editing < 0 && rules.length >= 40)
    return ($("error").textContent = "Maximum 40 routes.");
  rules[editing < 0 ? rules.length : editing] = {
    source,
    destination,
    active: rules[editing]?.active ?? true,
  };
  save();
  modal.close();
};
function report(err) {
  $("notice").textContent = err.message;
}
$("copy").onclick = async () => {
  const snapshot = JSON.stringify(rules);
  try {
    $("notice").textContent = "";
    const { url } = botMode
      ? { url: snapshot }
      : await api("publish", { rules });
    if (snapshot !== JSON.stringify(rules)) return;
    $("url").value = url;
    $("confirm").disabled = false;
    try {
      await navigator.clipboard.writeText(url);
      $("draft").textContent = botMode
        ? "Copied. Update SLACK_ROUTES and redeploy."
        : "Copied. Save this URL in Slack.";
    } catch {
      $("url").hidden = false;
      $("url").select();
    }
  } catch (err) {
    report(err);
  }
};
$("confirm").onclick = () => {
  localStorage.setItem(key + "-saved", JSON.stringify(rules));
  render();
};
async function refresh() {
  $("refresh").disabled = true;
  try {
    const { logs } = await api("logs", { rules });
    $("logs").replaceChildren();
    $("total").textContent = logs.filter(
      (l) => l.status === "Forwarded",
    ).length;
    $("quiet").hidden = !!logs.length;
    for (const l of logs)
      row(
        "logs",
        label(l.source),
        label(l.destination),
        new Date(l.ts * 1000).toLocaleString(),
        l.status,
        l.error || "—",
      );
  } catch (err) {
    report(err);
  } finally {
    $("refresh").disabled = false;
  }
}
$("refresh").onclick = refresh;
badge($("status"), "Disconnected", false);
try {
  const session = await api("session");
  if (session.botMode) {
    botMode = true;
    const link = $("connect").closest("a");
    link.hidden = true;
    if (session.canUnlock) {
      const unlock = document.createElement("button");
      unlock.textContent = "Unlock dashboard";
      link.after(unlock);
      unlock.onclick = () => document.querySelector("#unlock").showModal();
    }
    $("unlockForm").onsubmit = async (e) => {
      e.preventDefault();
      dashboardKey = $("password").value;
      try {
        const result = await api("session");
        if (!result.connected) throw Error("Enter the dashboard key.");
        $("unlock").close();
        $("password").value = "";
        link.nextElementSibling.hidden = true;
        showBot(result);
        await refresh();
      } catch (err) {
        dashboardKey = "";
        $("unlockError").textContent = err.message;
      }
    };
    for (const id of ["source", "destination"]) {
      const input = document.createElement("input");
      input.id = id;
      input.required = true;
      input.placeholder = "Channel ID";
      input.setAttribute("list", "channelIds");
      $(id).replaceWith(input);
    }
    $("publish").querySelector("p").textContent =
      "Paste the JSON into SLACK_ROUTES in Vercel and redeploy. This replaces all routes. Include every route you want to keep.";
    $("copy").textContent = "Copy routes JSON";
    $("url").setAttribute("aria-label", "Routes JSON");
    $("confirm").hidden = true;
    $("add").disabled = false;
    $("hint").textContent =
      "Add source and destination IDs to prepare a local routing draft.";
    $("quiet").textContent =
      "Use Vercel logs or set RELAY_DASHBOARD_KEY and unlock to view forwarding history.";
    key = "relay:bot:draft";
    rules = JSON.parse(localStorage.getItem(key) || "[]");
    badge($("status"), "Bot mode", false);
    $("name").textContent = "Local draft";
    render();
  } else if (session.connected) {
    badge($("status"), "Connected", true);
    $("connect").textContent = "Reconnect Slack";
    $("name").textContent = session.name;
    key = "relay:" + session.team;
    channels = session.channels;
    rules = JSON.parse(localStorage.getItem(key) || "[]");
    $("hint").textContent =
      channels.length < 2
        ? "Invite the bot to at least two channels and reload."
        : "Add a route to start forwarding.";
    $("add").disabled = channels.length < 2;
    render();
    await refresh();
  }
} catch (err) {
  report(err);
}

function showBot(session) {
  $("name").textContent = session.name;
  badge($("status"), "Connected", true);
  channels = session.channels;
  $("channelIds").replaceChildren(
    ...channels.map((c) => new Option("#" + c.name, c.id)),
  );
  deployed = session.deployed;
  key = "relay:bot:" + session.team;
  rules =
    JSON.parse(localStorage.getItem(key) || "null") ??
    deployed.map((r) => ({ ...r }));
  render();
}
