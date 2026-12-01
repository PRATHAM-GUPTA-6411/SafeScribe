/**
 * tools.js — Editor.js blocks for images and drawings
 *
 * Images are resized in the browser, encrypted, and stored as separate
 * Firestore documents (see app.js → media). The note only keeps an id.
 * Drawings are stored inside the note as strokes (see drawing.js).
 */
(function () {
  "use strict";

  const ICON_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5-5L6 20"/></svg>';
  const ICON_DRAW = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20c3-1 4-4 7-4s3 3 6 3 3-2 3-2"/><path d="m14 4 6 6-8 8H6v-6z"/></svg>';

  class ImageTool {
    static get toolbox() { return { title: "Image", icon: ICON_IMAGE }; }
    static get isReadOnlySupported() { return true; }
    static get pasteConfig() { return { files: { mimeTypes: ["image/*"] }, tags: [] }; }

    constructor({ data, config, readOnly, block }) {
      this.data = { att: data && data.att, w: data && data.w, h: data && data.h, caption: (data && data.caption) || "" };
      this.media = config.media;
      this.readOnly = readOnly;
      this.block = block;
      this.fresh = !this.data.att;
      this.wrap = document.createElement("div");
      this.wrap.className = "ss-media ss-image";
    }

    render() {
      this.draw();
      if (this.fresh && !this.readOnly) {
        setTimeout(() => { if (!this.data.att && !this.busy) this.pick(); }, 60);
      }
      return this.wrap;
    }

    draw() {
      const w = this.wrap;
      w.innerHTML = "";
      if (this.busy) {
        w.innerHTML = '<div class="media-placeholder">Encrypting image…</div>';
        return;
      }
      if (!this.data.att) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "media-placeholder";
        b.innerHTML = ICON_IMAGE + "<span>" + (this.readOnly ? "Image" : "Choose an image, or paste / drop one here") + "</span>";
        if (!this.readOnly) b.addEventListener("click", () => this.pick());
        w.appendChild(b);
        return;
      }
      const fig = document.createElement("figure");
      const img = document.createElement("img");
      img.alt = this.data.caption || "";
      if (this.data.w && this.data.h) img.style.aspectRatio = `${this.data.w} / ${this.data.h}`;
      img.className = "loading";
      this.media.url(this.data.att)
        .then((u) => { img.src = u; img.className = ""; })
        .catch(() => { img.replaceWith(Object.assign(document.createElement("div"), { className: "media-placeholder", textContent: "Image not available on this device yet" })); });
      fig.appendChild(img);
      const cap = document.createElement("figcaption");
      cap.contentEditable = String(!this.readOnly);
      cap.dataset.placeholder = this.readOnly ? "" : "Add a caption";
      cap.textContent = this.data.caption;
      cap.addEventListener("input", () => { this.data.caption = cap.textContent; });
      cap.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
      if (this.readOnly && !this.data.caption) cap.hidden = true;
      fig.appendChild(cap);
      w.appendChild(fig);
    }

    pick() {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.className = "ss-file-picker";
      input.hidden = true;
      input.addEventListener("change", () => {
        const f = input.files && input.files[0];
        input.remove();
        if (f) this.handle(f);
      });
      document.body.appendChild(input);
      input.click();
    }

    async handle(file) {
      this.busy = true;
      this.draw();
      try {
        const r = await this.media.upload(file);
        Object.assign(this.data, r);
      } catch (e) {
        this.media.error(e);
      }
      this.busy = false;
      this.draw();
      try { this.block.dispatchChange(); } catch (e) { /* ignore */ }
    }

    onPaste(event) {
      if (event.type === "file") {
        this.fresh = false;
        this.handle(event.detail.file);
      }
    }

    save() { return { ...this.data }; }
    validate(d) { return !!d.att; }
  }

  class DrawingTool {
    static get toolbox() { return { title: "Drawing", icon: ICON_DRAW }; }
    static get isReadOnlySupported() { return true; }

    constructor({ data, readOnly, block }) {
      this.fresh = !data || !Array.isArray(data.strokes);
      this.data = this.fresh ? window.SSDrawing.empty() : data;
      this.readOnly = readOnly;
      this.block = block;
      this.wrap = document.createElement("div");
      this.wrap.className = "ss-media ss-drawing";
    }

    render() {
      this.draw();
      if (this.fresh && !this.readOnly) setTimeout(() => this.edit(), 60);
      return this.wrap;
    }

    draw() {
      const w = this.wrap;
      w.innerHTML = "";
      if (!this.data.strokes.length) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "media-placeholder";
        b.innerHTML = ICON_DRAW + "<span>" + (this.readOnly ? "Empty drawing" : "Tap to draw") + "</span>";
        if (!this.readOnly) b.addEventListener("click", () => this.edit());
        w.appendChild(b);
        return;
      }
      const box = document.createElement("div");
      box.className = "drawing-box";
      box.innerHTML = window.SSDrawing.toSVG(this.data);
      if (!this.readOnly) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "btn small drawing-edit";
        edit.textContent = "Edit drawing";
        edit.addEventListener("click", () => this.edit());
        box.appendChild(edit);
        box.addEventListener("dblclick", () => this.edit());
      }
      w.appendChild(box);
    }

    async edit() {
      if (this.readOnly) return;
      this.fresh = false;
      const result = await window.SSDrawing.open(this.data);
      if (!result) return;
      this.data = result;
      this.draw();
      try { this.block.dispatchChange(); } catch (e) { /* ignore */ }
    }

    save() { return this.data; }
    validate(d) { return Array.isArray(d.strokes) && d.strokes.length > 0; }
  }

  window.SSTools = { ImageTool, DrawingTool };
})();
