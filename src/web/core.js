// Lightweight helper shim for self-contained Studio modules (e.g. melody-editor.js).

export const $ = (sel, root = document) => root.querySelector(sel);

export function toast(msg, kind = "info") {
  let host = document.getElementById("studio-toast-host");
  if (!host) {
    host = document.createElement("div");
    host.id = "studio-toast-host";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    if ("popover" in host) host.popover = "manual";
    document.body.appendChild(host);
  }
  if (typeof host.showPopover === "function") {
    try {
      if (host.matches(":popover-open")) host.hidePopover();
      host.showPopover();
    } catch {}
  }
  const item = document.createElement("div");
  item.className = `studio-toast ${kind}`;
  item.textContent = msg;
  host.appendChild(item);
  setTimeout(() => {
    item.classList.add("fade");
    setTimeout(() => {
      item.remove();
      if (!host.childElementCount && typeof host.hidePopover === "function") {
        try { host.hidePopover(); } catch {}
      }
    }, 250);
  }, 3200);
}

export function showError(err) {
  toast(err?.message || String(err || "Unknown error"), "error");
}

export function showDialog({ title = "", message = "", confirmText = "OK", cancelText = "Cancel", prompt = false, defaultValue = "" } = {}) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "studio-dialog";
    dlg.innerHTML = `
      <form method="dialog" class="studio-dialog-card">
        <h3></h3>
        <p></p>
        ${prompt ? `<input type="text" class="studio-dialog-input" />` : ""}
        <div class="studio-dialog-actions">
          ${cancelText ? `<button type="button" value="cancel" class="quiet"></button>` : ""}
          <button type="submit" value="ok" class="primary"></button>
        </div>
      </form>
    `;
    dlg.querySelector("h3").textContent = title;
    dlg.querySelector("p").textContent = message;
    const okBtn = dlg.querySelector('button[type="submit"]');
    okBtn.textContent = confirmText;
    const cancelBtn = dlg.querySelector('button[value="cancel"]');
    if (cancelBtn) {
      cancelBtn.textContent = cancelText;
      cancelBtn.addEventListener("click", () => {
        dlg.close();
        dlg.remove();
        resolve(prompt ? null : false);
      });
    }
    const input = dlg.querySelector(".studio-dialog-input");
    if (input) input.value = defaultValue;
    dlg.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      const val = input ? input.value : true;
      dlg.close();
      dlg.remove();
      resolve(val);
    });
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      dlg.close();
      dlg.remove();
      resolve(prompt ? null : false);
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    if (input) input.focus();
  });
}

export function triggerDownload(blobOrUrl, filename = "download") {
  const a = document.createElement("a");
  if (blobOrUrl instanceof Blob) {
    const url = URL.createObjectURL(blobOrUrl);
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } else {
    a.href = String(blobOrUrl);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

export async function api(path, options = {}) {
  const init = { ...options };
  if (init.json !== undefined) {
    init.headers = { "Content-Type": "application/json", ...(init.headers || {}) };
    init.body = JSON.stringify(init.json);
    delete init.json;
  }
  const res = await fetch(path, init);
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("application/json") ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) {
    throw new Error((data && data.error) || (typeof data === "string" && data) || `HTTP ${res.status}`);
  }
  return data;
}
