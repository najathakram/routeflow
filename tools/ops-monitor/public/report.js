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
  const uploaded = new Map(); // file key -> file id, so a retry never uploads a picture twice

  const counters = () => {
    for (const el of form.querySelectorAll("[data-count-for]")) {
      const input = document.getElementById(el.dataset.countFor);
      if (input) el.textContent = `${input.value.length} / ${el.dataset.max}`;
    }
  };
  form.addEventListener("input", counters);
  counters();

  const listPicked = () => {
    picked.textContent = "";
    for (const f of Array.from(picker.files).slice(0, MAX_FILES)) {
      const li = document.createElement("li");
      li.textContent = f.name;
      picked.appendChild(li);
    }
  };
  picker.addEventListener("change", listPicked);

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
      const files = Array.from(picker.files).slice(0, MAX_FILES);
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
