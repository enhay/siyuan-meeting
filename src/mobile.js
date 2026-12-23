"use strict";

const { Dialog, Menu, Protyle, openMobileFileById, showMessage } = require("siyuan");
const api = require("./siyuan-api");
const store = require("./meeting-store");
const { openImport } = require("./audio-import");
const { formatSeconds, formatDate, defaultMeetingTitle, isAssetPath, escapeHtml } = require("./util");

function element(tag, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function mobileIcon(name) {
  return `<svg class="meeting-icon" aria-hidden="true"><use href="#${name}"></use></svg>`;
}

function installMobile(plugin) {
  let dialog = null, importDialog = null, generation = 0;
  const close = () => { dialog?.destroy(); dialog = null; };
  const report = (error) => showMessage(error.message, 6000, "error");
  const button = (text, handler) => {
    const node = element("button", text);
    node.type = "button";
    node.className = "b3-button b3-button--outline";
    node.onclick = () => Promise.resolve().then(handler).catch(report);
    return node;
  };
  const shell = (title) => {
    close();
    const token = ++generation;
    const cleanups = [];
    let current;
    current = new Dialog({ title, width: "640px", content: '<div class="meeting-mobile"></div>',
      destroyCallback: () => {
        for (const cleanup of cleanups) cleanup();
        current?.element.querySelectorAll("audio").forEach((audio) => { audio.pause(); audio.removeAttribute("src"); audio.load(); });
        if (token === generation) generation++;
      } });
    dialog = current;
    const root = dialog.element.querySelector(".meeting-mobile");
    return { root, active: () => token === generation, onClose: (cleanup) => cleanups.push(cleanup),
      setTitle: (title) => { current.element.querySelector(".b3-dialog__header").textContent = title; } };
  };
  const openDocument = (id) => {
    close();
    openMobileFileById(plugin.app, id);
  };
  async function detail(id) {
    const { root, active, onClose, setTitle } = shell("会议");
    root.classList.add("meeting-mobile--detail");
    const toolbar = element("div");
    toolbar.className = "meeting-mobile-toolbar";
    const back = button("", list);
    back.className = "meeting-mobile-toolbar__back";
    back.innerHTML = `${mobileIcon("iconMeetingBack")}<span>返回</span>`;
    back.setAttribute("aria-label", "返回会议列表");
    const edit = button("编辑", () => {
      if (selected.docs.length === 1) return openDocument(selected.docs[0].id);
      const menu = new Menu("meeting-mobile-edit");
      for (const doc of selected.docs) menu.addItem({ label: escapeHtml(doc.title || selected.label), click: () => openDocument(doc.id) });
      const rect = edit.getBoundingClientRect();
      menu.open({ x: rect.right, y: rect.bottom });
    });
    edit.className = "meeting-mobile-toolbar__action";
    edit.disabled = true;
    edit.setAttribute("data-menu", "true");
    const more = button("", () => {
      const menu = new Menu("meeting-mobile-more");
      menu.addItem({ icon: "iconMeetingRefresh", label: "刷新会议", disabled: refreshing,
        click: () => void refresh().catch(report) });
      const rect = more.getBoundingClientRect();
      menu.open({ x: rect.right, y: rect.bottom });
    });
    more.className = "meeting-mobile-toolbar__icon";
    more.innerHTML = mobileIcon("iconMeetingMore");
    more.setAttribute("data-menu", "true");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-label", "更多会议操作");
    toolbar.append(back, edit, more);
    const nav = element("nav");
    nav.className = "meeting-mobile-tabs";
    nav.setAttribute("role", "tablist");
    nav.setAttribute("aria-label", "会议内容");
    const content = element("div");
    content.className = "meeting-mobile-content";
    const tabs = [
      { key: "notes", label: "笔记", docs: [], empty: "" },
      { key: "transcript", label: "转写", docs: [], empty: "尚无转写，可在电脑端转写后同步查看。" },
      { key: "summary", label: "纪要", docs: [], empty: "尚无纪要，可在电脑端生成后同步查看。" },
    ];
    let selected = tabs[0], meeting = null, saved = { recordings: [] }, refreshing = false;
    const readers = new Map();
    onClose(() => readers.forEach(({ editor }) => editor.destroy()));
    function syncTab(tab, reload = false) {
      if (!tab.loaded) return;
      const ids = tab.docs.map((doc) => doc.id).join(",");
      if (tab.renderedIds === ids) {
        if (reload) for (const doc of tab.docs) readers.get(doc.id).editor.reload(false);
        return;
      }
      const nodes = [];
      for (const doc of tab.docs) {
        if (tab.docs.length > 1) nodes.push(element("h3", doc.title));
        let record = readers.get(doc.id);
        if (!record) {
          const reader = element("div");
          reader.className = "meeting-mobile-reader";
          tab.panel.append(reader);
          const editor = new Protyle(plugin.app, reader, {
            blockId: doc.id, mode: "wysiwyg", action: ["cb-get-all"],
            render: { background: false, title: false, gutter: false, breadcrumb: false, scroll: true },
            after: (instance) => { if (active()) instance.disable(); },
          });
          record = { reader, editor };
          readers.set(doc.id, record);
        } else if (reload) record.editor.reload(false);
        nodes.push(record.reader);
      }
      if (!tab.docs.length) {
        const hint = element("p", tab.empty);
        hint.className = "meeting-import-hint";
        nodes.push(hint);
      }
      tab.panel.replaceChildren(...nodes);
      tab.renderedIds = ids;
    }
    function selectTab(tab, focus = false) {
      selected = tab;
      root.dataset.view = tab.key;
      for (const item of tabs) {
        const selectedNow = item === tab;
        item.button.setAttribute("aria-selected", String(selectedNow));
        item.button.tabIndex = selectedNow ? 0 : -1;
        item.panel.hidden = !selectedNow;
      }
      edit.disabled = !tab.docs.length;
      edit.setAttribute("aria-label", `在思源中编辑${tab.label}`);
      edit.setAttribute("aria-haspopup", tab.docs.length > 1 ? "menu" : "false");
      if (focus) tab.button.focus();
      tab.loaded = true;
      syncTab(tab);
      for (const doc of tab.docs) readers.get(doc.id).editor.resize();
    }
    for (const tab of tabs) {
      tab.button = button(tab.label, () => selectTab(tab));
      tab.button.className = "meeting-mobile-tab";
      tab.button.id = `meeting-${generation}-${tab.key}-tab`;
      tab.button.setAttribute("role", "tab");
      tab.panel = element("section");
      tab.panel.id = `meeting-${generation}-${tab.key}-panel`;
      tab.panel.className = "meeting-mobile-panel";
      tab.panel.setAttribute("role", "tabpanel");
      tab.panel.setAttribute("aria-labelledby", tab.button.id);
      tab.button.setAttribute("aria-controls", tab.panel.id);
      nav.append(tab.button);
      content.append(tab.panel);
    }
    nav.addEventListener("keydown", (event) => {
      const index = tabs.findIndex((tab) => tab.button === event.target);
      if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      selectTab(tabs[next], true);
    });
    content.addEventListener("click", (event) => {
      const link = event.target.closest('[data-href], a[href], [data-type~="block-ref"]');
      const href = link?.getAttribute("data-href") || link?.getAttribute("href")
        || (link?.getAttribute("data-id") ? `siyuan://blocks/${link.getAttribute("data-id")}` : "");
      const target = tabs.find((tab) => tab.docs.some((doc) => href === `siyuan://blocks/${doc.id}`));
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      selectTab(target);
    }, true);
    const recordings = element("details");
    recordings.className = "meeting-mobile-recordings";
    const recordingCount = element("summary");
    recordingCount.className = "meeting-mobile-recordings__summary";
    const recordingSummaryLabel = element("span", "录音 · 0");
    recordingCount.append(recordingSummaryLabel);
    recordingCount.insertAdjacentHTML("beforeend", mobileIcon("iconMeetingChevron"));
    const recordingList = element("div");
    recordingList.className = "meeting-mobile-recordings__list";
    const add = button("添加录音", () => {
      importDialog = openImport(meeting, () => active() ? refresh() : undefined);
    });
    add.className = "b3-button b3-button--outline meeting-mobile-add";
    add.disabled = true;
    const addHint = element("p", "这场会议仍在录音，请结束后再添加文件。");
    addHint.className = "meeting-import-hint";
    recordings.append(recordingCount, add, recordingList);
    const player = element("div");
    player.className = "meeting-mobile-player";
    player.hidden = true;
    const playing = element("span");
    const audio = element("audio");
    audio.controls = true;
    audio.preload = "none";
    audio.onerror = () => showMessage("录音暂时无法播放，请确认附件已同步；若当前设备不支持其编码，可在原录音设备回听。", 6000, "error");
    player.append(playing, audio);
    function renderRecordings() {
      if (saved.recordings.length) {
        recordings.insertBefore(add, recordingList);
      } else {
        recordings.before(add);
      }
      recordings.hidden = !saved.recordings.length;
      recordingSummaryLabel.textContent = `录音 · ${saved.recordings.length}`;
      add.disabled = ["recording", "paused"].includes(meeting.status);
      recordingList.replaceChildren();
      if (add.disabled) add.after(addHint);
      else addHint.remove();
      for (const recording of saved.recordings) {
        const name = recording.originalName || `录音 ${recording.index}`;
        const choose = button("", async () => {
          if (audio.dataset.recordingId !== recording.recordingId) {
            audio.pause();
            audio.src = `/${recording.assetPath}`;
            audio.dataset.recordingId = recording.recordingId;
            audio.setAttribute("aria-label", name);
            audio.load();
          }
          playing.textContent = name;
          player.hidden = false;
          recordings.open = false;
          for (const control of recordingList.querySelectorAll("button")) control.setAttribute("aria-pressed", String(control === choose));
          await audio.play();
        });
        choose.className = "meeting-mobile-recording";
        choose.disabled = !isAssetPath(recording.assetPath);
        choose.setAttribute("aria-label", `播放${name}`);
        choose.setAttribute("aria-pressed", String(audio.dataset.recordingId === recording.recordingId));
        choose.append(element("span", name), element("small", `${formatSeconds(recording.seconds)}${choose.disabled ? " · 未归档" : ""}`));
        recordingList.append(choose);
      }
    }
    const loading = element("div");
    loading.className = "meeting-mobile-status";
    loading.setAttribute("role", "status");
    loading.innerHTML = '<span class="meeting-spinner" aria-hidden="true"></span><span>加载中…</span>';
    root.append(toolbar, loading);
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      root.setAttribute("aria-busy", "true");
      try {
        const next = await store.getMeeting(id);
        const [nextSaved, transcript, summaries] = await Promise.all([
          store.readRecordings(next), store.findChild(id, "transcript"), store.readSummaries(next),
        ]);
        if (!active()) return;
        if (!meeting) loading.replaceWith(nav, content, recordings, player);
        meeting = next;
        saved = nextSaved;
        setTitle(meeting.title);
        tabs[0].docs = [{ id: meeting.id, title: "笔记" }];
        tabs[1].docs = transcript ? [transcript] : [];
        tabs[2].docs = summaries;
        const docIds = new Set(tabs.flatMap((tab) => tab.docs.map((doc) => doc.id)));
        for (const [docId, record] of readers) {
          if (!docIds.has(docId)) { record.editor.destroy(); readers.delete(docId); }
        }
        for (const tab of tabs) syncTab(tab, true);
        selectTab(selected);
        renderRecordings();
      } catch (error) {
        if (active() && !meeting) {
          loading.hidden = false;
          loading.textContent = error.message;
          loading.append(button("重试", refresh));
          return;
        }
        throw error;
      } finally {
        refreshing = false;
        if (active()) root.setAttribute("aria-busy", "false");
      }
    }
    await refresh();
  }

  function create() {
    const { root, active } = shell("新建会议");
    const titleLabel = element("label", "会议名称");
    const title = element("input");
    title.className = "b3-text-field";
    title.value = defaultMeetingTitle();
    titleLabel.append(title);
    const notebookLabel = element("label", "保存到笔记本");
    const notebook = element("select");
    notebook.className = "b3-select";
    for (const item of api.notebooks()) {
      const option = element("option", item.name);
      option.value = item.id;
      notebook.append(option);
    }
    notebook.value = api.currentNotebookId();
    notebookLabel.append(notebook);
    const actions = element("div");
    actions.className = "meeting-mobile-actions";
    const back = button("返回", list);
    back.className = "b3-button b3-button--cancel";
    const submit = button("创建会议", async () => {
      submit.disabled = true;
      try {
        const meeting = await store.createMeeting({ title: title.value, notebookId: notebook.value });
        if (active()) await detail(meeting.id);
      } finally { submit.disabled = false; }
    });
    submit.className = "b3-button b3-button--text";
    actions.append(back, submit);
    root.append(titleLabel, notebookLabel, actions);
  }
  async function list() {
    const { root, active } = shell("会议");
    const head = element("div");
    head.className = "meeting-mobile-list-head";
    const search = element("input");
    search.className = "b3-text-field";
    search.type = "search";
    search.placeholder = "搜索会议";
    search.setAttribute("aria-label", "搜索会议标题");
    const createBtn = button("新建会议", create);
    createBtn.className = "b3-button b3-button--text";
    head.append(search, createBtn);
    const content = element("div");
    content.className = "meeting-mobile-list";
    content.innerHTML = '<div class="meeting-mobile-status" role="status"><span class="meeting-spinner" aria-hidden="true"></span><span>正在读取会议…</span></div>';
    root.append(head, content);
    const meetings = await store.listMeetings(500);
    if (!active()) return;
    const render = () => {
      content.replaceChildren();
      const visible = meetings.filter((meeting) => meeting.title.toLowerCase().includes(search.value.trim().toLowerCase()));
      for (const meeting of visible) {
        const row = button("", () => detail(meeting.id));
        row.className = "meeting-mobile-item";
        const body = element("span");
        body.className = "meeting-mobile-item__body";
        const date = formatDate(meeting.firstRecordedAt || meeting.startedAt || meeting.created);
        const titleNode = element("span", meeting.title);
        titleNode.className = "meeting-mobile-item__title";
        body.append(titleNode, element("small", [date, `${meeting.segments} 段录音`].filter(Boolean).join(" · ")));
        row.append(body);
        row.insertAdjacentHTML("beforeend", mobileIcon("iconMeetingChevron"));
        content.append(row);
      }
      if (!visible.length) {
        const empty = element("p", meetings.length ? "没有匹配的会议" : "还没有会议，创建后即可添加已有录音。");
        empty.className = "meeting-mobile-empty";
        content.append(empty);
      }
    };
    search.oninput = render;
    render();
  }
  plugin.addTopBar({ icon: "iconMeetingMic", title: "会议", position: "right", callback: () => void list().catch(report) });
  return { destroy() { generation++; close(); importDialog?.destroy(); } };
}

module.exports = { installMobile };
