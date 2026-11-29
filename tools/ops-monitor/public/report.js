// The tester report form's script. Loaded from /report.js (the CSP allows no inline script). It holds
// no token and no key: the only credential in the browser is the HttpOnly cookie. Every sentence
// it shows comes from data-msg-* attributes the server put on the form.
(() => {
  const MAX_FILES = 3;
  const MAX_BYTES = 5 * 1024 * 1024;

  // My reports: show each sent date in the reader's own format (the page carries the plain date).
  for (const el of document.querySelectorAll(".rp-head[data-sent]")) {
    const when = new Date(el.dataset.sent);
    const at = el.textContent.lastIndexOf(" · ");
    if (Number.isNaN(when.getTime()) || at < 0) continue;
    el.textContent = el.textContent.slice(0, at + 3) + when.toLocaleDateString();
  }

  const form = document.getElementById("report-form");
  if (!form) return;
  const alertBox = document.getElementById("rp-alert");
  const receipt = document.getElementById("rp-receipt");
  const receiptId = document.getElementById("rp-receipt-id");
  const send = document.getElementById("rp-send");
  const picker = document.getElementById("f-files");
  const picked = document.getElementById("rp-picked");
  const addBtn = document.getElementById("rp-add");
  const shotHelp = document.getElementById("rp-shot-help");
  const uploaded = new Map(); // file key -> file id, so a retry never uploads a picture twice
  let chosen = []; // the pictures she added, in order (at most MAX_FILES)

  const counters = () => {
    for (const el of form.querySelectorAll("[data-count-for]")) {
      const input = document.getElementById(el.dataset.countFor);
      if (input) el.textContent = `${input.value.length} / ${el.dataset.max}`;
    }
  };
  form.addEventListener("input", counters);
  counters();

  // SA-C 7254304801: each picture shows its name and a Remove button ("Remove {file name}"); at MAX_FILES the Add button is
  // off and the help line says why. The words come from the help line's data-msg-* attributes.
  const listPicked = () => {
    picked.textContent = "";
    chosen.forEach((f, i) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = f.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "rp-remove";
      remove.textContent = shotHelp.dataset.msgShotRemove;
      remove.setAttribute("aria-label", `${shotHelp.dataset.msgShotRemove} ${f.name}`);
      remove.addEventListener("click", () => {
        chosen = chosen.filter((_, j) => j !== i);
        listPicked();
        addBtn.focus();
      });
      li.append(name, remove);
      picked.appendChild(li);
    });
    const full = chosen.length >= MAX_FILES;
    addBtn.disabled = full;
    shotHelp.textContent = full ? shotHelp.dataset.msgShotFull : shotHelp.dataset.msgShotHelp;
  };
  addBtn.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    for (const f of Array.from(picker.files)) if (chosen.length < MAX_FILES) chosen.push(f);
    picker.value = ""; // the same picture can be added again after a Remove
    listPicked();
  });

  const say = (code) => {
    const key = `msg${code
      .split("-")
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join("")}`;
    alertBox.textContent = form.dataset[key] || form.dataset.msgSaveFailed || "";
    alertBox.hidden = false;
  };
  const codeOf = (res, body, upload) => {
    if (body && typeof body.code === "string") return body.code;
    if (res.status === 401) return "signed-out";
    if (upload && res.status === 413) return "too-big";
    if (upload && res.status === 415) return "wrong-kind";
    return "save-failed";
  };
  const field = (name) => (form.elements[name] ? form.elements[name].value : "");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    send.disabled = true;
    alertBox.hidden = true;
    receipt.hidden = true;
    try {
      const files = chosen.slice(0, MAX_FILES);
      for (const f of files) {
        if (f.size > MAX_BYTES) return say("too-big");
      }
      const ids = [];
      for (const f of files) {
        const key = `${f.name}|${f.size}|${f.lastModified}`;
        let id = uploaded.get(key);
        if (!id) {
          const res = await fetch("/report/upload", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": f.type || "application/octet-stream" },
            body: f,
          });
          const body = await res.json().catch(() => null);
          if (!res.ok) return say(codeOf(res, body, true));
          id = body.fileId;
          uploaded.set(key, id);
        }
        ids.push(id);
      }
      const res = await fetch("/report", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: field("title"),
          doing: field("doing"),
          happened: field("happened"),
          expected: field("expected"),
          page: field("page"),
          signedInAs: field("signedInAs"),
          device: field("device"),
          severity: field("severity"),
          files: ids,
        }),
      });
      const body = await res.json().catch(() => null);
      if (res.status !== 201 || !body || !body.shortId) return say(codeOf(res, body, false));
      receiptId.textContent = body.shortId;
      receipt.hidden = false;
      form.reset();
      uploaded.clear();
      chosen = [];
      listPicked();
      counters();
      receipt.scrollIntoView({ block: "nearest" });
    } catch {
      say("save-failed");
    } finally {
      send.disabled = false;
    }
  });
})();
