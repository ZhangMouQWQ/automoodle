// ==UserScript==
// @name         Moodle 题库助手 - 云端版
// @namespace    http://tampermonkey.net/
// @version      4.6.6
// @description  qid 唯一键防重复、整门课程一键抓取（自动遍历所有 quiz 的 review 页）、引号脏数据清洗、限流退避、性能优化（防抖保存/DOM监听/状态刷新、归一化缓存、管理面板分片渲染）
// @author       github.ZhangMouQWQ
// @updateURL    https://raw.githubusercontent.com/ZhangMouQWQ/automoodle/refs/heads/main/Moodle.js
// @downloadURL  https://raw.githubusercontent.com/ZhangMouQWQ/automoodle/refs/heads/main/Moodle.js
// @match        https://moodle.syxy.ouchn.cn/*
// @match        https://*.ouchn.cn/*
// @match        https://*.moodle.*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @connect      tiku.gzt.us.ci
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    /* ==================== 云端配置（必填） ==================== */
    const CLOUD_CONFIG = {
        enabled: true,
        endpoint: 'https://tiku.gzt.us.ci',
        token: 'admin',
        autoSync: true,
        autoDownload: true,
    };

    function cloudRequest(method, data) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url: `${CLOUD_CONFIG.endpoint}/api/bank?token=${encodeURIComponent(CLOUD_CONFIG.token)}`,
                headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
                data: data === undefined ? undefined : JSON.stringify(data),
                timeout: 20000,
                onload(response) {
                    let result;
                    try {
                        result = JSON.parse(response.responseText);
                    } catch (error) {
                        reject(new Error(`云端返回非 JSON (HTTP ${response.status})`));
                        return;
                    }
                    if (response.status < 200 || response.status >= 300) {
                        reject(new Error(result.error || `云端请求失败 (HTTP ${response.status})`));
                        return;
                    }
                    resolve(result);
                },
                onerror(details) {
                    console.error('[Cloud] GM_xmlhttpRequest failed:', details);
                    const reason = details?.error || details?.statusText || details?.responseText;
                    reject(new Error(reason ? `云端网络请求失败: ${reason}` : '云端网络请求失败；请查看控制台错误详情'));
                },
                ontimeout() { reject(new Error('云端请求超时')); },
            });
        });
    }

    const CONFIG = {
        questionContainer: '.que',
        titleSelector: '.qtext',
        optionsSelector: '.answer',
        optionItemSelector: 'div[class^="r"]',
        matchThreshold: 0.82,
        multianswerMatchThreshold: 0.98,
        debug: true
    };

    /* ==================== 当前测验上下文 ==================== */
    // attempt = 一次作答记录ID（每次重考都会变），cmid = 活动ID（固定），
    // 二者都不能当题目身份，只能用于限定/加权；题目身份用 qid。
    const QuizContext = {
        attempt: null,
        cmid: null,
        refresh() {
            const p = new URLSearchParams(location.search);
            this.attempt = p.get('attempt') || null;
            if (/\/mod\/quiz\//.test(location.pathname)) {
                this.cmid = p.get('cmid') || p.get('id') || null;
            } else {
                this.cmid = p.get('cmid') || null;
            }
            return this;
        }
    };
    QuizContext.refresh();

    /* ==================== 全局状态锁 ==================== */
    let isCapturing = false;
    let isSyncing = false;
    let syncQueued = false;   // 同步请求被锁挡住时排队，锁释放后重试一次
    let hadFeedbackOnLoad = false;
    let lastUrl = location.href;

    /* ==================== 云端 API ==================== */
    const CloudAPI = {
        async sync() {
            if (!CLOUD_CONFIG.enabled) return;
            // 上一次同步尚未结束（锁 3 秒内）时不再静默丢弃，而是排队等待锁释放后重试，
            // 避免页面快速跳转时抓取后的自动同步被吞掉，看起来像是本地题库不更新
            if (isSyncing) {
                if (!syncQueued) {
                    syncQueued = true;
                    setTimeout(() => { syncQueued = false; this.sync(); }, 3500);
                }
                return;
            }
            isSyncing = true;
            try {
                const cloudData = await cloudRequest('GET');

                // 云端存的 key 是录入端当时生成的（可能是题干截断键），
                // 直接用云端 key 合并会把本地已有的同题（题干键）漏掉、造成重复计数。
                // 统一按记录的 qid 归一到 q_<qid> 键，和本地 import/migrateKeys 的行为一致。
                let inserted = 0, replaced = 0;
                const beforeKeys = Object.keys(bank.data).length;
                for (const rawKey in cloudData) {
                    const rec = cloudData[rawKey];
                    if (!rec || !rec.title) continue;
                    const key = rec.qid ? 'q_' + rec.qid : rawKey;
                    const local = bank.data[key];
                    if (!local) {
                        bank.data[key] = rec;
                        inserted++;
                    } else if ((rec.time || 0) > (local.time || 0)) {
                        bank.data[key] = rec;
                        replaced++;
                    } else if ((rec.time || 0) === (local.time || 0) && (rec.count || 0) > (local.count || 0)) {
                        bank.data[key] = rec;
                        replaced++;
                    }
                }
                const afterMerge = Object.keys(bank.data).length;
                bank.migrateKeys();
                const afterMigrate = Object.keys(bank.data).length;
                bank.save();
                const result = await cloudRequest('POST', bank.data);

                console.log(`[Cloud] 合并诊断：云端 keys=${Object.keys(cloudData).length}，本地合并前=${beforeKeys}，合并后=${afterMerge}，migrateKeys 后=${afterMigrate}，新增=${inserted}，更新=${replaced}`);
                FloatWindow.showToast(`☁️ 同步完成：新增 ${inserted} 题，更新 ${replaced} 题，云端共 ${result.count} 题`, 'success');
                FloatWindow.updateStatus();
            } catch (e) {
                console.error('[Cloud]', e);
                FloatWindow.showToast('⚠️ 云端同步失败: ' + e.message, 'warning');
            } finally {
                // 同步结束后短暂防抖即可，原来固定锁 3 秒导致快速页面跳转时后续同步被吞
                setTimeout(() => { isSyncing = false; }, 500);
            }
        },

        async download() {
            if (!CLOUD_CONFIG.enabled) return;
            try {
                const cloudData = await cloudRequest('GET');
                let updated = 0;
                for (const rawKey in cloudData) {
                    const rec = cloudData[rawKey];
                    if (!rec || !rec.title) continue;
                    const key = rec.qid ? 'q_' + rec.qid : rawKey;
                    const local = bank.data[key];
                    if (!local) {
                        bank.data[key] = rec;
                        updated++;
                    } else if ((rec.time || 0) > (local.time || 0)) {
                        bank.data[key] = rec;
                        updated++;
                    } else if ((rec.time || 0) === (local.time || 0) && (rec.count || 0) > (local.count || 0)) {
                        bank.data[key] = rec;
                        updated++;
                    }
                }
                bank.migrateKeys();
                bank.save();
                FloatWindow.updateStatus();
                if (updated > 0) FloatWindow.showToast(`☁️ 下载完成：更新 ${updated} 题`, 'success');
            } catch (e) {
                console.error('[Cloud]', e);
            }
        },

        async upload() {
            if (!CLOUD_CONFIG.enabled) return;
            if (isSyncing) {
                if (!syncQueued) {
                    syncQueued = true;
                    setTimeout(() => { syncQueued = false; this.upload(); }, 3500);
                }
                return;
            }
            isSyncing = true;
            try {
                const result = await cloudRequest('POST', bank.data);
                FloatWindow.showToast(`☁️ 上传完成：云端共 ${result.count} 题`, 'success');
            } catch (e) {
                console.error('[Cloud]', e);
                FloatWindow.showToast('⚠️ 云端上传失败', 'warning');
            } finally {
                setTimeout(() => { isSyncing = false; }, 500);
            }
        }
    };

    /* ==================== 题库引擎 ==================== */
    class QuestionBank {
        constructor() {
            this.storageKey = 'moodle_bank_cloud_v4';
            this.data = this.load();
            // 高频调用路径使用防抖保存，避免每题都全量序列化写存储
            this._saveTimer = null;
            // 题干归一化结果缓存：find/add 每次调用都对全部记录做正则归一化，
            // 缓存后字符串比较即可，题量大时差距是数量级的
            this._normCache = new Map();
            this._normFullCache = new Map();
        }
        load() {
            try { return JSON.parse(GM_getValue(this.storageKey, '{}')); }
            catch (e) { return {}; }
        }
        save() {
            if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
            GM_setValue(this.storageKey, JSON.stringify(this.data));
        }
        // 批量录入期间调用：合并多次写入为一次，页面关闭前由 init 里的 beforeunload 兜底落盘
        saveSoon(delay = 800) {
            if (this._saveTimer) return;
            this._saveTimer = setTimeout(() => {
                this._saveTimer = null;
                GM_setValue(this.storageKey, JSON.stringify(this.data));
            }, delay);
        }
        normalizeFullCached(text) {
            let v = this._normFullCache.get(text);
            if (v === undefined) {
                v = this.normalizeFull(text);
                this._normFullCache.set(text, v);
            }
            return v;
        }
        normalizeFull(text) {
            return TextCleaner.unifyQuotes(text)
                .replace(/^\d+[\.\、]\s*/, '')
                .replace(/\s+/g, '')
                .replace(/[，。？！.,?!;；]/g, '')
                .toLowerCase()
                .trim();
        }
        normalize(text, type) {
            const cacheKey = (type || '') + '' + text;
            let v = this._normCache.get(cacheKey);
            if (v === undefined) {
                const r = this.normalizeFullCached(text);
                v = type === 'multianswer' ? r.substring(0, 300) : r.substring(0, 60);
                this._normCache.set(cacheKey, v);
            }
            return v;
        }
        // qid 是 Moodle 题库中该题的稳定ID，重考/换课程/换 attempt 都不变，
        // 用它做键才能彻底避免"题干前60字相同"造成的误命中。
        keyFor(title, type, qid) {
            return qid ? 'q_' + qid : this.normalize(title, type);
        }
        hash(s) {
            let h1 = 0x811c9dc5, h2 = 0x01000193;
            for (let i = 0; i < s.length; i++) {
                const c = s.charCodeAt(i);
                h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
                h2 = (h2 + c * (i + 1)) >>> 0;
            }
            return h1.toString(36) + h2.toString(36);
        }
        rememberCmid(record, cmid) {
            if (!record || !cmid) return;
            cmid = String(cmid);
            if (!Array.isArray(record.cmids)) record.cmids = [];
            if (record.cmids.includes(cmid)) return;
            record.cmids.unshift(cmid);
            record.cmids = record.cmids.slice(0, 10);
            this.saveSoon();
        }
        similarity(s1, s2, type) {
            s1 = this.normalize(s1, type); s2 = this.normalize(s2, type);
            if (s1 === s2) return 1.0;
            const longer = s1.length > s2.length ? s1 : s2;
            const shorter = s1.length > s2.length ? s2 : s1;
            if (longer.length === 0) return 1.0;
            if (longer.includes(shorter)) return 0.95;
            let same = 0;
            for (let i = 0; i < shorter.length; i++) if (longer[i] === shorter[i]) same++;
            return same / longer.length;
        }

        // 旧数据是按「题干截断键」存的，这里用完整题干精确认领，
        // 同时要求选项集合一致，避免「题干相同但科目/选项不同」的题被误认领。
        findLegacyByFullTitle(title, type, options) {
            const full = this.normalizeFullCached(title);
            const optKey = (options || []).map(o => String(o).trim()).sort().join('\n');
            for (const k in this.data) {
                const rec = this.data[k];
                if (!rec || !rec.title || rec.qid) continue;
                if (this.normalizeFullCached(rec.title) !== full) continue;
                const recOptKey = (rec.options || []).map(o => String(o).trim()).sort().join('\n');
                if (options && options.length > 0 && rec.options && rec.options.length > 0 && recOptKey !== optKey) {
                    continue; // 题干相同但选项不同，是另一道题，不能认领
                }
                return { key: k, record: rec };
            }
            return null;
        }

        add(title, options, answers, type, subCount, qid, cmid) {
            let key = this.keyFor(title, type, qid);
            const cleanAnswers = answers.map(a => a.trim());
            const cleanOptions = options.map(o => o.trim());

            // 没有 qid 时，若题干键已被另一道「前60字相同但完整题干不同」的题占用，
            // 就退化用完整题干的哈希当键，保证两题各自独立而不是互相覆盖。
            if (!qid && this.data[key]) {
                const occupant = this.data[key];
                if (this.normalizeFullCached(occupant.title) !== this.normalizeFullCached(title)) {
                    key = 'f_' + this.hash(this.normalizeFullCached(title));
                }
            }

            let existing = this.data[key];

            // 页面有 qid 时，除了当前键，还要认领「同题但没 qid」的旧记录：
            // 云端已有 q_<qid> 而本地残留旧题干键时，不认领就会留下两份。
            // 必须传入选项做一致性校验，防止「题干相同但选项不同」的题被误认领。
            if (qid) {
                const legacy = this.findLegacyByFullTitle(title, type, cleanOptions);
                if (legacy && legacy.key !== key) {
                    if (!existing) {
                        existing = legacy.record;
                        this.data[key] = existing;
                        existing.qid = String(qid);
                    } else {
                        // 两份都要合并成一个：count 相加，取更新的答案
                        const keep = (legacy.record.time || 0) > (existing.time || 0) ? legacy.record : existing;
                        existing.answers = keep.answers;
                        existing.options = keep.options;
                        existing.count = (existing.count || 1) + (legacy.record.count || 1);
                        existing.time = Math.max(existing.time || 0, legacy.record.time || 0);
                        existing.qid = String(qid);
                        const cmids = new Set([...(existing.cmids || []), ...(legacy.record.cmids || [])]);
                        if (cmids.size) existing.cmids = [...cmids];
                    }
                    delete this.data[legacy.key];
                    this.log('🔗 认领旧记录到 qid 键', legacy.key.substring(0, 20) + '...', '→', key);
                }
            }

            if (existing) {
                let changed;
                let oldAnswersDisplay, newAnswersDisplay;
                if (type === 'ddmatch' || type === 'multianswer') {
                    changed = JSON.stringify(existing.answers) !== JSON.stringify(cleanAnswers) ||
                            JSON.stringify(existing.options) !== JSON.stringify(cleanOptions);
                    oldAnswersDisplay = existing.answers;
                    newAnswersDisplay = cleanAnswers;
                } else {
                    const oldSorted = [...existing.answers].sort();
                    const newSorted = [...cleanAnswers].sort();
                    changed = JSON.stringify(oldSorted) !== JSON.stringify(newSorted);
                    oldAnswersDisplay = oldSorted;
                    newAnswersDisplay = newSorted;
                }

                if (changed) {
                    existing.answers = cleanAnswers;
                    existing.options = cleanOptions;
                    existing.time = Date.now();
                    existing.count++;
                    existing.qid = existing.qid || (qid ? String(qid) : undefined);
                    // 新抓到的答案更完整时，清掉不完整标记
                    if (type === 'multianswer') {
                        existing.incomplete = (subCount > 0 && cleanAnswers.some(a => !a)) ? true : undefined;
                    }
                    this.rememberCmid(existing, cmid);
                    this.saveSoon();
                    this.log('🔄 答案更新', `"${title.substring(0,30)}..."`, '旧:', oldAnswersDisplay.join('、'), '→ 新:', newAnswersDisplay.join('、'));
                    FloatWindow.updateStatus();
                    return { action: 'updated', oldAnswers: oldAnswersDisplay, newAnswers: newAnswersDisplay };
                } else {
                    existing.count++;
                    existing.time = Date.now();
                    existing.qid = existing.qid || (qid ? String(qid) : undefined);
                    this.rememberCmid(existing, cmid);
                    this.saveSoon();
                    this.log('✅ 录入(重复)', `"${title.substring(0,30)}..."`, '→', cleanAnswers.join('、'));
                    FloatWindow.updateStatus();
                    return { action: 'duplicate' };
                }
            }

            this.data[key] = {
                title: title.trim(),
                options: cleanOptions,
                answers: cleanAnswers,
                time: Date.now(),
                count: 1,
                type: type || 'unknown',
                subCount: type === 'multianswer' ? (subCount || answers.length) : 0,
                qid: qid ? String(qid) : undefined,
                cmids: cmid ? [String(cmid)] : [],
                incomplete: type === 'multianswer' && subCount > 0 && answers.some(a => !a) ? true : undefined
            };
            this.saveSoon();
            this.log('✅ 新录入', `"${title.substring(0,30)}..."`, '→', cleanAnswers.join('、'));
            FloatWindow.updateStatus();
            return { action: 'new' };
        }

        find(title, type, subCount, qid) {
            // 1) qid 命中：唯一且绝对可靠
            if (qid) {
                const byQid = this.data['q_' + qid];
                if (byQid) return byQid;
            }

            // 2) 题干键精确命中：必须完整题干一致，否则视为碰撞，拒绝返回
            const key = this.normalize(title, type);
            const fullTitle = this.normalizeFullCached(title);
            const fkey = 'f_' + this.hash(fullTitle);
            if (this.data[fkey] && this.normalizeFullCached(this.data[fkey].title) === fullTitle) {
                return this.data[fkey];
            }
            if (this.data[key]) {
                const record = this.data[key];
                const sameFullTitle = this.normalizeFullCached(record.title) === fullTitle;
                if (!sameFullTitle) {
                    this.log('⚠️ 题干键碰撞已拒绝', `"${title.substring(0,30)}..."`);
                } else if (type === 'multianswer' && subCount && record.subCount && record.subCount !== subCount) {
                    this.log('⚠️ 精确匹配但子问题数量不符');
                } else {
                    return record;
                }
            }

            const threshold = type === 'multianswer' ? CONFIG.multianswerMatchThreshold : CONFIG.matchThreshold;
            let bestMatch = null, bestSim = 0;
            const exactTies = new Set();

            for (const k in this.data) {
                const record = this.data[k];
                if (type === 'multianswer') {
                    if (record.type !== 'multianswer') continue;
                    if (subCount && record.subCount && record.subCount !== subCount) continue;
                }
                if (type === 'ddmatch' && record.type !== 'ddmatch') continue;
                // 已知两侧 qid 却不同 → 不是同一题，禁止模糊匹配误伤
                if (qid && record.qid && String(record.qid) !== String(qid)) continue;
                const sim = this.similarity(record.title, title, type);
                if (sim >= 0.999) exactTies.add(k);
                if (sim >= threshold && sim > bestSim) {
                    bestSim = sim;
                    bestMatch = record;
                }
            }

            // 题干完全相同但存在多道不同的题（各自不同 qid）→ 无法判定，宁可不答
            if (!qid && exactTies.size > 1) {
                this.log('⚠️ 存在多道题干相同的题，已跳过以避免错答', `"${title.substring(0,30)}..."`);
                return null;
            }

            if (bestMatch) {
                this.log('🔍 模糊匹配', bestSim.toFixed(3), `"${title.substring(0,30)}..."`);
                return bestMatch;
            }
            return null;
        }

        getAll() { return Object.values(this.data).sort((a, b) => b.time - a.time); }
        clear() { this.data = {}; this.save(); FloatWindow.updateStatus(); }
        export() { return JSON.stringify(this.data, null, 2); }

        import(jsonStr, mode = 'merge') {
            let imported;
            try { imported = JSON.parse(jsonStr); }
            catch (e) { return { success: false, error: 'JSON 解析失败：' + e.message, count: 0 }; }
            if (typeof imported !== 'object' || imported === null) {
                return { success: false, error: '数据格式错误', count: 0 };
            }

            let count = 0;
            if (mode === 'overwrite') {
                this.data = imported;
                count = Object.keys(imported).length;
            } else {
                for (const rawKey in imported) {
                    const newRecord = imported[rawKey];
                    if (!newRecord || !newRecord.title) continue;
                    // 有 qid 的记录一律落到 q_<qid>，避免与旧题干键并存成两份
                    const key = newRecord.qid ? 'q_' + newRecord.qid : rawKey;
                    const existing = this.data[key];
                    if (!existing) {
                        this.data[key] = newRecord;
                        count++;
                    } else {
                        if ((newRecord.time || 0) > (existing.time || 0)) {
                            this.data[key] = newRecord;
                        } else if ((newRecord.time || 0) === (existing.time || 0) && (newRecord.count || 0) > (existing.count || 0)) {
                            this.data[key] = newRecord;
                        }
                        count++;
                    }
                }
            }
            this.save();
            FloatWindow.updateStatus();
            return { success: true, count: count, total: Object.keys(this.data).length };
        }

        getStats() {
            const all = this.getAll();
            return { total: all.length, repeated: all.filter(q => q.count > 1).length };
        }
        // 把带 qid 的记录统一迁到 q_<qid> 键；无 qid 的记录保持题干键不变。
        // 旧版本存的是截断题干键，与 qid 键并存会导致同题两份，这里合并去重。
        migrateKeys() {
            let moved = 0, merged = 0;
            for (const k of Object.keys(this.data)) {
                const rec = this.data[k];
                if (!rec || !rec.qid) continue;
                const target = 'q_' + rec.qid;
                if (k === target) continue;
                this.data[target] = rec;
                delete this.data[k];
                moved++;
            }
            // 预先为所有带 qid 记录建立归一化标题索引，把合并查找从 O(n²) 降为 O(n)
            const qidIndex = {};
            for (const k of Object.keys(this.data)) {
                const rec = this.data[k];
                if (!rec || !rec.qid || !rec.title) continue;
                qidIndex[this.normalizeFullCached(rec.title)] = k;
            }
            // 题干相同不代表同题：不同科目的题可能题干恰好一样，但选项/qid 不同。
            // 合并必须同时满足「归一化题干相同」且「选项集合一致」，避免误合并。
            const optionsEqual = (a, b) => {
                const sa = (a.options || []).map(o => String(o).trim()).sort().join('\n');
                const sb = (b.options || []).map(o => String(o).trim()).sort().join('\n');
                return sa === sb;
            };
            for (const k of Object.keys(this.data)) {
                const rec = this.data[k];
                if (!rec || rec.qid || !rec.title) continue;
                const twin = qidIndex[this.normalizeFullCached(rec.title)];
                if (twin && twin !== k && optionsEqual(this.data[twin], rec)) {
                    const a = this.data[twin], b = rec;
                    const keep = (b.time || 0) > (a.time || 0) ? b : a;
                    this.data[twin] = Object.assign({}, a, b, keep, {
                        qid: a.qid,
                        cmids: a.cmids || b.cmids,
                        count: (a.count || 1) + (b.count || 1)
                    });
                    delete this.data[k];
                    merged++;
                }
            }
            if (moved || merged) {
                this.saveSoon();
                this.log('🧩 键迁移完成', '迁移', moved, '合并', merged);
            }
            return { moved, merged };
        }
        log(...args) { if (CONFIG.debug) console.log('[Moodle题库]', ...args); }
    }

    const bank = new QuestionBank();

    /* ==================== 文本清洗工具 ==================== */
    const TextCleaner = {
        unifyQuotes(text) {
            return text
                .replace(/[\u2018\u2019\u201B\uFF07]/g, "'")
                .replace(/[\u201C\u201D]/g, '"')
                .replace(/[\u2013\u2014]/g, '-');
        },
        // Moodle 的题干/选项里偶尔会多出一个不成对的引号（如 ..."物理交互""），
        // 只剥掉多余的那个，成对的引号必须保留，否则会把 "两个一百年" 的右引号吃掉。
        balanceQuotes(text) {
            let s = String(text || '').trim();
            const count = (str, ch) => (str.split(ch).length - 1);
            for (let i = 0; i < 6; i++) {
                let changed = false;
                // 双引号：剥掉多余的不成对尾部引号
                if (s.endsWith('""')) { s = s.slice(0, -1); changed = true; }
                if (count(s, '"') % 2 === 1 && s.endsWith('"')) { s = s.slice(0, -1); changed = true; }
                // 单引号只在「整段被它包裹」时才算引号；
                // I'm / it's / don't 里的 ' 是英文缩写，不能剥。
                if (s.length > 2 && s.startsWith("'") && s.endsWith("'") && count(s, "'") === 2) {
                    s = s.slice(1, -1); changed = true;
                }
                s = s.trim();
                if (!changed) break;
            }
            return s;
        },
        cleanAnswer(text) {
            // 注意：unifyQuotes 已把全角引号统一成半角 " 和 '，
            // 因此这里必须用半角引号，否则剥离不到、答案会残留 ""
            let s = this.unifyQuotes(text)
                .replace(/^[a-dA-D][.．、)）\]］]\s*/i, '')
                .replace(/^[：:]\s*/, '')
                .trim();

            // 引号可能包在句末标点内（如 "错"。），交替清理直到得到可匹配的选项文本
            for (let i = 0; i < 3; i++) {
                const m = /^(["'『「«‹])([\s\S]*)(["'』」»›])$/.exec(s);
                if (m) s = m[2].trim();
                s = this.balanceQuotes(s)
                    .replace(/[。！？!?]+$/, '')
                    .replace(/\.$/, '')
                    .trim();
            }
            return s;
        },
        extractAnswerPart(text) {
            return this.unifyQuotes(text)
                .replace(/^.*?正确答案是[是为]?\s*[：:]?\s*/i, '')
                .replace(/^.*?The correct answer is\s*[：:]?\s*/i, '')
                .replace(/^.*?Correct answer\s*[：:]?\s*/i, '')
                .trim();
        },
        extractFromFeedbackSpan(element) {
            const feedbackSpan = element.querySelector('.feedbackspan');
            if (!feedbackSpan) return null;
            let html = feedbackSpan.innerHTML;
            html = html.replace(/<br\s*\/?>/gi, '\n');
            const temp = document.createElement('div');
            temp.innerHTML = html;
            let text = this.unifyQuotes((temp.innerText || temp.textContent).trim());
            const match = text.match(/正确答案[：:]\s*([^\n]+)/i);
            if (match) {
                let ans = match[1].trim();
                ans = ans.replace(/得分.*$/, '').trim();
                ans = ans.replace(/分$/, '').trim();
                return ans;
            }
            return null;
        }
    };

    /* ==================== 解析器 ==================== */
    const Parser = {
        getQuestions() {
            return document.querySelectorAll(CONFIG.questionContainer);
        },

        getTitle(el) {
            const classes = el.className || '';
            if (classes.includes('multianswer')) {
                let text = '';
                const qtext = el.querySelector('.qtext');
                if (qtext) {
                    text = (qtext.innerText || qtext.textContent).trim();
                } else {
                    const formulation = el.querySelector('.formulation');
                    if (formulation) {
                        const clone = formulation.cloneNode(true);
                        clone.querySelectorAll('.subquestion, .accesshide, input[type="hidden"], .yui3-widget').forEach(e => e.remove());
                        text = (clone.innerText || clone.textContent).trim();
                    }
                }
                if (text) {
                    if (text.length > 100) text = text.substring(0, 100) + '...';
                    return text.replace(/^\s*\d+[\.\、]\s*/, '').trim();
                }
                return 'multianswer 题目';
            }

            const titleEl = el.querySelector(CONFIG.titleSelector);
            if (!titleEl) return null;
            return (titleEl.innerText || titleEl.textContent)
                .replace(/^\s*\d+[\.\、]\s*/, '').trim();
        },

        getQuestionType(el) {
            const classes = el.className || '';
            if (classes.includes('multianswer')) return 'multianswer';
            if (classes.includes('truefalse')) return 'truefalse';
            if (classes.includes('multichoiceset')) return 'multichoiceset';
            if (classes.includes('multichoice')) return 'multichoice';
            if (classes.includes('ddmatch')) return 'ddmatch';
            return 'unknown';
        },

        getSubCount(el) {
            if (!el.classList.contains('multianswer')) return 0;
            return el.querySelectorAll('.subquestion').length;
        },

        // Moodle 在每题里埋了 questionflagpostdata，值形如
        //   qaid=45861630&qubaid=2804425&qid=283959&slot=2&checksum=...
        // qid 是题库中该题的稳定 ID（重考/换 attempt/换课程都不变），
        // 作为唯一键可以彻底避免题干重复/截断造成的误命中。
        getQid(el) {
            const flag = el.querySelector('.questionflagpostdata');
            if (flag && flag.value) {
                const m = /(?:^|[?&])qid=(\d+)/.exec(flag.value);
                if (m) return m[1];
            }
            // 注意：.que 的 id 形如 question-{qubaid}-{slot}，那是作答实例ID而非 qid，
            // 因此不能用它兜底，否则每次重考都会生成新键。宁可回退到题干键。
            return null;
        },

        getOptions(el) {
            const classes = el.className || '';
            if (classes.includes('multianswer')) {
                return [{ text: '_multianswer_', fullText: '_multianswer_', element: null, input: null, index: 0 }];
            }

            if (classes.includes('ddmatch')) {
                const rows = el.querySelectorAll('table.answer tbody tr');
                return Array.from(rows).map((row, idx) => {
                    const textEl = row.querySelector('.text');
                    const text = textEl ? (textEl.innerText || textEl.textContent).trim() : '';
                    const select = row.querySelector('select');
                    return {
                        text: TextCleaner.unifyQuotes(text),
                        fullText: TextCleaner.unifyQuotes(text),
                        element: row,
                        input: select,
                        index: idx
                    };
                }).filter(o => o.text);
            }

            const container = el.querySelector(CONFIG.optionsSelector);
            if (!container) return [];
            const items = container.querySelectorAll(CONFIG.optionItemSelector);
            return Array.from(items).map((item, idx) => {
                const input = item.querySelector('input[type="radio"], input[type="checkbox"]');
                if (!input) return null;
                if (input.value === "-1" || input.classList.contains('sr-only') || item.classList.contains('sr-only')) return null;

                let text = '';
                const flexFill = item.querySelector('.flex-fill.ml-1, .flex-fill');
                if (flexFill) text = flexFill.innerText || flexFill.textContent;
                else {
                    const dFlex = item.querySelector('.d-flex.w-100, [data-region="answer-label"]');
                    if (dFlex) text = dFlex.innerText || dFlex.textContent;
                }
                if (!text) {
                    const label = item.querySelector('label');
                    if (label) text = label.innerText || label.textContent;
                }
                if (!text) {
                    const clone = item.cloneNode(true);
                    clone.querySelectorAll('input').forEach(i => i.remove());
                    text = clone.innerText || clone.textContent;
                }

                text = text.trim();
                const cleanText = text.replace(/^([a-dA-D])[.\．、)\）\]\］]\s*/i, '').trim();
                return {
                    text: TextCleaner.balanceQuotes(TextCleaner.unifyQuotes(cleanText)),
                    fullText: TextCleaner.balanceQuotes(TextCleaner.unifyQuotes(text)),
                    element: item,
                    input: input,
                    index: idx
                };
            }).filter(o => o && o.text && !o.text.includes('清空我的选择'));
        },

        detectAnswers(el, options) {
            const classes = el.className || '';

            if (classes.includes('multianswer')) {
                const answers = [];
                const subs = el.querySelectorAll('.subquestion');
                subs.forEach((sub, idx) => {
                    let ans = null;
                    ans = TextCleaner.extractFromFeedbackSpan(sub);
                    if (!ans) {
                        const textInput = sub.querySelector('input[type="text"]');
                        if (textInput) {
                            const isCorrect = textInput.classList.contains('correct') || sub.querySelector('.fa-check, .text-success');
                            if (isCorrect) ans = TextCleaner.unifyQuotes(textInput.value.trim());
                        }
                    }
                    if (!ans) {
                        const select = sub.querySelector('select');
                        if (select) {
                            const selected = select.querySelector('option[selected]');
                            if (selected && selected.value !== '') {
                                ans = TextCleaner.unifyQuotes((selected.innerText || selected.textContent).trim());
                            }
                        }
                    }
                    answers.push(ans || '');
                });
                return answers;
            }

            if (classes.includes('ddmatch')) {
                const answersMap = {};
                const rightAnswerEl = el.querySelector('.rightanswer');
                if (rightAnswerEl) {
                    const table = rightAnswerEl.querySelector('table.correctanswertable, table.generaltable');
                    if (table) {
                        const rows = table.querySelectorAll('tbody tr');
                        rows.forEach(row => {
                            const cells = row.querySelectorAll('td');
                            if (cells.length >= 2) {
                                const leftText = TextCleaner.unifyQuotes((cells[0].innerText || cells[0].textContent).trim());
                                const rightText = TextCleaner.unifyQuotes((cells[1].innerText || cells[1].textContent).trim());
                                answersMap[leftText] = rightText;
                            }
                        });
                    }
                }
                return options.map(opt => answersMap[opt.text] || '');
            }

                        const answers = [];
            const rightAnswerEl = el.querySelector('.rightanswer');
            if (rightAnswerEl) {
                let ansTexts = [];

                // 策略1：按 <p> 提取
                const childPs = rightAnswerEl.querySelectorAll('p');
                if (childPs.length > 1) {
                    childPs.forEach(p => {
                        let text = TextCleaner.unifyQuotes((p.innerText || p.textContent).trim());
                        text = text.replace(/^[,，、;；\s]+/, '').replace(/[,，、;；\s]+$/, '').trim();
                        if (text) ansTexts.push(text);
                    });
                    bank.log('🔍 按 <p> 提取到', ansTexts.length, '个答案片段');
                }

                // 策略2：回退到 innerText
                if (ansTexts.length === 0) {
                    let rightText = TextCleaner.unifyQuotes((rightAnswerEl.innerText || rightAnswerEl.textContent).trim());
                    let ansPart = TextCleaner.extractAnswerPart(rightText);
                    bank.log('🔍 rightanswer 原始文本:', rightText.substring(0, 80));
                    bank.log('🔍 提取后 ansPart:', ansPart.substring(0, 80));
                    ansTexts.push(ansPart);
                }

                // 对每个片段尝试匹配，失败则用 smartSplit 贪心合并分割
                for (const ansText of ansTexts) {
                    const cleanAns = TextCleaner.cleanAnswer(ansText);
                    const found = this.findOption(options, cleanAns, ansText);
                    if (found) {
                        bank.log('✅ 匹配成功:', ansText.substring(0, 40), '→', found.text);
                        if (!answers.includes(found.text)) answers.push(found.text);
                    } else {
                        bank.log('⚠️ 片段未匹配，尝试 smartSplit:', ansText.substring(0, 40));
                        const splitResults = this.smartSplit(ansText, options);
                        for (const splitAns of splitResults) {
                            const cleanSplitAns = TextCleaner.cleanAnswer(splitAns);
                            const splitFound = this.findOption(options, cleanSplitAns, splitAns);
                            if (splitFound) {
                                bank.log('✅ smartSplit 匹配:', splitAns.substring(0, 40), '→', splitFound.text);
                                if (!answers.includes(splitFound.text)) answers.push(splitFound.text);
                            } else {
                                bank.log('❌ smartSplit 未匹配:', splitAns);
                            }
                        }
                    }
                }
            }
            if (answers.length > 0) return answers;

            const feedbackSpan = el.querySelector('.feedbackspan');
            if (feedbackSpan) {
                const text = TextCleaner.unifyQuotes((feedbackSpan.innerText || feedbackSpan.textContent).trim());
                const match = text.match(/正确答案[：:]\s*(.+)/i);
                if (match) {
                    const ansPart = match[1].trim();
                    const ansList = ansPart.split(/[,，、;；]\s*/).map(s => s.trim()).filter(s => s);
                    for (const ans of ansList) {
                        const cleanAns = TextCleaner.cleanAnswer(ans);
                        const found = this.findOption(options, cleanAns, ans);
                        if (found && !answers.includes(found.text)) answers.push(found.text);
                    }
                }
            }
            if (answers.length > 0) return answers;

            const allItems = el.querySelectorAll('div[class^="r"]');
            allItems.forEach(item => {
                if (item.classList.contains('correct') || item.querySelector('.correct')) {
                    const input = item.querySelector('input[type="radio"], input[type="checkbox"]');
                    if (!input || input.value === "-1") return;
                    const opt = options.find(o => o.element === item);
                    if (opt && !answers.includes(opt.text)) answers.push(opt.text);
                }
            });
            if (answers.length > 0) return answers;

            options.forEach(opt => {
                if (opt.input && opt.input.checked) {
                    const parent = opt.element.closest('div[class^="r"]');
                    if (parent && parent.classList.contains('correct')) {
                        if (!answers.includes(opt.text)) answers.push(opt.text);
                    }
                }
            });
            if (answers.length > 0) return answers;

            const elText = el.innerText || el.textContent;
            if (elText.includes('正确答案')) {
                const lines = elText.split('\n');
                for (const line of lines) {
                    if (line.includes('正确答案')) {
                        const match = line.match(/正确答案[是为：:]?\s*(.+)/);
                        if (match) {
                            const ansPart = match[1].trim();
                            const ansList = ansPart.split(/[,，、;；]\s*/).map(s => s.trim()).filter(s => s);
                            for (const ans of ansList) {
                                const cleanAns = TextCleaner.cleanAnswer(ans);
                                const found = this.findOption(options, cleanAns, ans);
                                if (found && !answers.includes(found.text)) answers.push(found.text);
                            }
                        }
                    }
                }
            }
            return answers;
        },

        findOption(options, cleanAns, rawAns) {
            if (CONFIG.debug) {
                bank.log('🔍 findOption 查找:', 'cleanAns=', cleanAns, 'rawAns=', rawAns);
            }
            const result = options.find(o => {
                const oText = o.text.trim();
                const oFull = o.fullText.trim();

                if (oText === cleanAns || oFull === cleanAns) {
                    if (CONFIG.debug) bank.log('  ✅ 精确匹配:', oText);
                    return true;
                }
                if (oText === rawAns || oFull === rawAns) {
                    if (CONFIG.debug) bank.log('  ✅ 原始精确匹配:', oText);
                    return true;
                }

                const textLenDiff = Math.abs(oText.length - cleanAns.length);
                if (textLenDiff <= 1 && (oText.includes(cleanAns) || cleanAns.includes(oText))) {
                    if (CONFIG.debug) bank.log('  ✅ 包含匹配(长度差≤1):', oText, '~', cleanAns);
                    return true;
                }
                const fullLenDiff = Math.abs(oFull.length - rawAns.length);
                if (fullLenDiff <= 1 && (oFull.includes(rawAns) || rawAns.includes(oFull))) {
                    if (CONFIG.debug) bank.log('  ✅ fullText包含(长度差≤1):', oFull, '~', rawAns);
                    return true;
                }

                if (oText.replace(/\s+/g, '').replace(/[，。；]/g, '') === cleanAns.replace(/\s+/g, '').replace(/[，。；]/g, '')) {
                    if (CONFIG.debug) bank.log('  ✅ 去空格标点匹配:', oText);
                    return true;
                }

                const sim = bank.similarity(oText, cleanAns, null);
                if (sim > 0.9 && textLenDiff <= 1) {
                    if (CONFIG.debug) bank.log('  ✅ 相似度匹配(长度差≤1):', oText, 'sim=', sim.toFixed(3));
                    return true;
                }
                return false;
            });
            if (CONFIG.debug && !result) bank.log('  ❌ 未找到匹配');
            return result;
        },
                smartSplit(text, options) {
            const separators = /[,，、;；]\s*/;
            const parts = text.split(separators).map(s => s.trim()).filter(s => s);
            const result = [];
            let i = 0;
            while (i < parts.length) {
                let found = false;
                // 从长到短贪心合并，优先匹配更长的完整答案
                for (let len = Math.min(parts.length - i, 6); len >= 1; len--) {
                    const candidate = parts.slice(i, i + len).join('，');
                    const cleanCandidate = TextCleaner.cleanAnswer(candidate);
                    if (this.findOption(options, cleanCandidate, candidate)) {
                        result.push(candidate);
                        i += len;
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    result.push(parts[i]);
                    i++;
                }
            }
            return result;
        }
    };

    /* ==================== 核心逻辑 ==================== */
    const Core = {
        async capture() {
            if (isCapturing) return;
            isCapturing = true;
            try {
                const questions = Parser.getQuestions();
                let newCount = 0, dupCount = 0, updateCount = 0;
                const skipped = [];

                questions.forEach((qEl, idx) => {
                    const title = Parser.getTitle(qEl);
                    const qno = qEl.querySelector('.qno')?.textContent?.trim() || (idx + 1);
                    const qType = Parser.getQuestionType(qEl);
                    const subCount = Parser.getSubCount(qEl);
                    const qid = Parser.getQid(qEl);

                    if (!title) { skipped.push({ no: qno, reason: '无标题' }); return; }

                    const options = Parser.getOptions(qEl);
                    if (options.length === 0 && qType !== 'multianswer') {
                        skipped.push({ no: qno, reason: '无选项', title: title.substring(0, 20) });
                        return;
                    }

                    const answers = Parser.detectAnswers(qEl, options);

                    if (answers.length === 0 || answers.every(a => !a)) {
                        skipped.push({ no: qno, reason: '未检测到答案', title: title.substring(0, 20) });
                        bank.log('⏭️ 无答案', `第${qno}题 "${title.substring(0,40)}..."`);
                        return;
                    }

                    bank.log(`📥 第${qno}题抓取结果:`, '类型:', qType, '答案:', answers, '选项:', options.map(o => o.text));

                    const result = bank.add(title, options.map(o => o.text), answers, qType, subCount, qid, QuizContext.cmid);
                    if (result.action === 'new') newCount++;
                    else if (result.action === 'duplicate') dupCount++;
                    else if (result.action === 'updated') updateCount++;
                });

                bank.save();
                const stats = bank.getStats();
                let msg = `📚 新录入 ${newCount} 题`;
                if (dupCount > 0) msg += ` | 📌 重复 ${dupCount} 题`;
                if (updateCount > 0) msg += ` | 🔄 更新 ${updateCount} 题答案`;
                msg += ` | 共 ${stats.total} 题`;

                if (skipped.length > 0) {
                    msg += ` | ⚠️ 跳过 ${skipped.length} 题`;
                    console.log('[Moodle题库] 跳过的题目:', skipped);
                    const autoEl = document.getElementById('mfp-auto');
                    if (autoEl) {
                        autoEl.innerHTML = `<span style="color:#f59e0b;cursor:pointer" title="查看控制台了解详情">⚠️ 跳过 ${skipped.length} 题 (F12)</span>`;
                    }
                }

                const toastType = updateCount > 0 ? 'warning' : (newCount > 0 ? 'success' : 'info');
                FloatWindow.showToast(msg, toastType);
                FloatWindow.updateStatus();

                if (CLOUD_CONFIG.enabled && CLOUD_CONFIG.autoSync) {
                    setTimeout(() => CloudAPI.sync(), 500);
                }
            } finally {
                setTimeout(() => { isCapturing = false; }, 2000);
            }
        },

        async answer() {
            if (CLOUD_CONFIG.enabled && CLOUD_CONFIG.autoDownload) {
                await CloudAPI.download();
            }

            const questions = Parser.getQuestions();
            let answered = 0, missed = 0;

            questions.forEach(qEl => {
                const title = Parser.getTitle(qEl);
                if (!title) return;
                const qType = Parser.getQuestionType(qEl);
                const subCount = Parser.getSubCount(qEl);
                const qid = Parser.getQid(qEl);

                const record = bank.find(title, qType, subCount, qid);
                if (!record) {
                    missed++;
                    bank.log('❌ 未命中', `"${title.substring(0,40)}..."`, `类型:${qType} 子问题:${subCount}`);
                    return;
                }

                // 标记为 incomplete 的完形填空有没抓到的空位，作答反而会错，直接跳过
                if (record.incomplete && qType === 'multianswer') {
                    missed++;
                    bank.log('⏭️ 跳过不完整的完形填空', `"${title.substring(0,40)}..."`);
                    return;
                }

                if (qType === 'multianswer') {
                    const subs = qEl.querySelectorAll('.subquestion');
                    let filled = 0;
                    subs.forEach((sub, idx) => {
                        if (idx >= record.answers.length) return;
                        const ans = record.answers[idx];
                        if (!ans) return;

                        const select = sub.querySelector('select');
                        if (select) {
                            const options = Array.from(select.querySelectorAll('option')).filter(o => o.value !== '');
                            let target = options.find(o => {
                                const text = TextCleaner.unifyQuotes((o.innerText || o.textContent).trim());
                                return text.toUpperCase() === ans.toUpperCase();
                            });
                            if (!target) {
                                target = options.find(o => {
                                    const text = TextCleaner.unifyQuotes((o.innerText || o.textContent).trim());
                                    return text.replace(/\s+/g, '').toUpperCase() === ans.replace(/\s+/g, '').toUpperCase();
                                });
                            }
                            if (target) {
                                select.value = target.value;
                                select.dispatchEvent(new Event('change', { bubbles: true }));
                                sub.style.cssText = `background: #d1fae5 !important; border: 2px solid #10b981 !important; border-radius: 4px !important; padding: 2px 6px; transition: all 0.3s; display: inline-block;`;
                                filled++;
                            }
                            return;
                        }

                        const textInput = sub.querySelector('input[type="text"]');
                        if (textInput) {
                            textInput.value = ans;
                            textInput.dispatchEvent(new Event('input', { bubbles: true }));
                            textInput.dispatchEvent(new Event('change', { bubbles: true }));
                            sub.style.cssText = `background: #d1fae5 !important; border: 2px solid #10b981 !important; border-radius: 4px !important; padding: 2px 6px; transition: all 0.3s; display: inline-block;`;
                            filled++;
                            return;
                        }
                    });

                    if (filled > 0) answered++;
                    return;
                }

                if (qType === 'ddmatch') {
                    const options = Parser.getOptions(qEl);
                    const answerMap = {};
                    record.options.forEach((optText, idx) => {
                        answerMap[optText] = record.answers[idx];
                    });

                    let filled = 0;
                    options.forEach(opt => {
                        const ansText = answerMap[opt.text];
                        if (!ansText) return;

                        const select = opt.input;
                        if (!select) return;

                        const selectOptions = Array.from(select.querySelectorAll('option')).filter(o => o.value !== '0' && o.value !== '');
                        let target = selectOptions.find(o => {
                            const text = TextCleaner.unifyQuotes((o.innerText || o.textContent).trim());
                            return text.toUpperCase() === ansText.toUpperCase();
                        });
                        if (!target) {
                            target = selectOptions.find(o => {
                                const text = TextCleaner.unifyQuotes((o.innerText || o.textContent).trim());
                                return text.replace(/\s+/g, '').toUpperCase() === ansText.replace(/\s+/g, '').toUpperCase();
                            });
                        }
                        if (target) {
                            select.value = target.value;
                            select.dispatchEvent(new Event('change', { bubbles: true }));
                            opt.element.style.cssText = `background: #d1fae5 !important; border: 2px solid #10b981 !important; border-radius: 4px !important; padding: 2px 6px; transition: all 0.3s;`;
                            filled++;
                            bank.log('✅ 自动选择', opt.text, '→', ansText);
                        } else {
                            bank.log('⚠️ 未匹配', ansText, '可选:', selectOptions.map(o => (o.innerText || o.textContent).trim()).join(' | '));
                        }
                    });

                    if (filled > 0) answered++;
                    return;
                }

                const options = Parser.getOptions(qEl);
                if (options.length === 0) return;

                let selected = 0;
                record.answers.forEach(ans => {
                    let target = Parser.findOption(options, ans, ans);
                    // 兼容旧版题库中存储的选项字母（如 A/B/C/D）
                    if (!target && /^[a-dA-D]$/.test(ans.trim())) {
                        const letter = ans.trim().toUpperCase();
                        target = options.find(o => {
                            const m = o.fullText.match(/^([a-dA-D])[.．、)）\\]］]\\s*/i);
                            return m && m[1].toUpperCase() === letter;
                        });
                    }
                    if (!target) {
                        target = options.find(o => bank.similarity(o.text, ans, null) > 0.9);
                    }
                    if (target) {
                        if (target.input.type === 'checkbox') {
                            if (!target.input.checked) { target.input.click(); target.input.checked = true; }
                        } else {
                            target.input.click(); target.input.checked = true;
                        }
                        target.input.dispatchEvent(new Event('change', { bubbles: true }));
                        target.element.style.cssText = `background: #d1fae5 !important; border: 2px solid #10b981 !important; border-radius: 6px !important; transition: all 0.3s;`;
                        selected++;
                        bank.log('✅ 自动选择', ans, '→', target.text);
                    } else {
                        bank.log('⚠️ 未匹配', ans, '可选:', options.map(o=>o.text).join(' | '));
                    }
                });

                if (selected > 0) answered++;
            });

            FloatWindow.showToast(`✅ 自动作答 ${answered} 题 | ❌ 未命中 ${missed} 题`, answered > 0 ? 'success' : 'warning');
        }
    };

    /* ==================== 整门课程题库抓取 ==================== */
    // 题库不在独立文件里，题目来自课程的每个 quiz 活动；
    // 只要有过作答记录，review.php 就会连正确答案一起渲染，可逐题抽取。
    const Harvester = {
        running: false,
        sleep(ms) { return new Promise(r => setTimeout(r, ms)); },

        // Moodle 会限流，连续请求会返回 418，需要退避重试
        async fetchDoc(url, retries = 6) {
            for (let i = 1; i <= retries; i++) {
                let res;
                try {
                    res = await fetch(url, { credentials: 'include' });
                } catch (e) {
                    // ERR_EMPTY_RESPONSE / 网络抖动 也会出现，同样需要退避
                    bank.log(`⏳ ${url} 网络异常，第 ${i} 次重试：${e.message}`);
                    await this.sleep(5000 * i);
                    continue;
                }
                if (res.ok) return new DOMParser().parseFromString(await res.text(), 'text/html');
                if (res.status === 404 || res.status === 403) return null;
                bank.log(`⏳ ${url} 返回 ${res.status}，第 ${i} 次重试`);
                await this.sleep(5000 * i);
            }
            return null;
        },

        getCourseId() {
            const m = /(?:^|\s)course-(\d+)(?:\s|$)/.exec(document.body.className || '');
            if (m) return m[1];
            const p = new URLSearchParams(location.search);
            if (/\/course\//.test(location.pathname)) return p.get('id');
            return null;
        },

        parseQuiz(doc) {
            const rows = [];
            doc.querySelectorAll(CONFIG.questionContainer).forEach(qEl => {
                // 说明类条目（一、单项选择题 这种）没有题目和答案，跳过
                if (/\bdescription\b/.test(qEl.className || '')) return;
                const type = Parser.getQuestionType(qEl);
                const title = Parser.getTitle(qEl);
                if (!title) return;
                const qid = Parser.getQid(qEl);
                const options = Parser.getOptions(qEl);
                const answers = Parser.detectAnswers(qEl, options);
                if (!answers.length || answers.every(a => !a)) return;
                const subCount = Parser.getSubCount(qEl);
                rows.push({
                    title,
                    qid,
                    type,
                    subCount,
                    options: options.map(o => o.text),
                    answers,
                    // 完形填空有空位没抓到，标记后答题端会跳过，避免填错
                    incomplete: type === 'multianswer' && subCount > 0 && answers.some(a => !a)
                });
            });
            return rows;
        },

        async harvest() {
            if (this.running) { FloatWindow.showToast('⏳ 抓取进行中，请稍候', 'warning'); return; }
            this.running = true;
            const btn = document.getElementById('mfp-harvest');
            const restore = () => {
                this.running = false;
                if (btn) { btn.disabled = false; btn.textContent = '📚 抓取整门课程'; }
            };
            if (btn) { btn.disabled = true; btn.textContent = '⏳ 抓取中...'; }

            try {
                const courseId = this.getCourseId();
                if (!courseId) {
                    FloatWindow.showToast('❌ 请在课程页面内使用', 'error');
                    return restore();
                }

                const courseDoc = await this.fetchDoc(`/course/view.php?id=${courseId}`);
                if (!courseDoc) { FloatWindow.showToast('❌ 无法读取课程页面', 'error'); return restore(); }

                const cmids = [...new Set([...courseDoc.querySelectorAll('a[href*="/mod/quiz/view.php"]')]
                    .map(a => (a.getAttribute('href').match(/[?&]id=(\d+)/) || [])[1])
                    .filter(Boolean))];

                if (!cmids.length) { FloatWindow.showToast('⚠️ 本课程没有测验活动', 'warning'); return restore(); }
                bank.log('📚 发现测验:', cmids.join(', '));
                FloatWindow.showToast(`📚 发现 ${cmids.length} 个测验，开始抓取`, 'info');

                let newCount = 0, dupCount = 0, updateCount = 0, attempts = 0, failed = 0;

                for (const cmid of cmids) {
                    const viewDoc = await this.fetchDoc(`/mod/quiz/view.php?id=${cmid}`);
                    if (!viewDoc) { failed++; continue; }

                    const attemptIds = [...new Set([...viewDoc.querySelectorAll('a[href*="review.php?attempt="]')]
                        .map(a => (a.getAttribute('href').match(/attempt=(\d+)/) || [])[1])
                        .filter(Boolean))];

                    if (!attemptIds.length) {
                        bank.log(`⚠️ 测验 ${cmid} 无已完成作答，无法读取答案`);
                        continue;
                    }

                    for (const attempt of attemptIds) {
                        const doc = await this.fetchDoc(`/mod/quiz/review.php?attempt=${attempt}&cmid=${cmid}`);
                        if (!doc) { failed++; continue; }
                        attempts++;

                        for (const row of this.parseQuiz(doc)) {
                            const r = bank.add(row.title, row.options, row.answers, row.type, row.subCount, row.qid, cmid);
                            if (r.action === 'new') newCount++;
                            else if (r.action === 'duplicate') dupCount++;
                            else if (r.action === 'updated') updateCount++;
                        }
                        FloatWindow.scheduleUpdate();
                        await this.sleep(3500);   // 控制请求频率，避免触发 418
                    }
                    await this.sleep(2000);
                }

                bank.migrateKeys();
                bank.save();
                const stats = bank.getStats();
                let msg = `📚 新录入 ${newCount} 题`;
                if (dupCount) msg += ` | 📌 重复 ${dupCount}`;
                if (updateCount) msg += ` | 🔄 更新 ${updateCount}`;
                msg += ` | 共 ${stats.total} 题`;
                if (failed) msg += ` | ⚠️ 失败 ${failed}`;
                FloatWindow.showToast(msg, newCount > 0 ? 'success' : 'info');
                bank.log(`✅ 抓取完成：${cmids.length} 测验 / ${attempts} 次作答`);

                if (CLOUD_CONFIG.enabled && CLOUD_CONFIG.autoSync) {
                    setTimeout(() => CloudAPI.sync(), 500);
                }
            } catch (e) {
                console.error('[Harvester]', e);
                FloatWindow.showToast('❌ 抓取失败: ' + e.message, 'error');
            } finally {
                restore();
            }
        }
    };

    /* ==================== 悬浮窗 UI ==================== */
    const FloatWindow = {
        container: null,
        isMinimized: false,
        dragOffset: { x: 0, y: 0 },
        _statusTimer: null,

        create() {
            if (this.container) return;
            const div = document.createElement('div');
            div.id = 'moodle-float-panel';
            div.style.cssText = `
                position: fixed; top: 100px; right: 20px; width: 220px;
                background: rgba(255,255,255,0.95); backdrop-filter: blur(10px);
                border: 1px solid rgba(226,232,240,0.8); border-radius: 16px;
                box-shadow: 0 10px 40px rgba(0,0,0,0.15), 0 0 0 1px rgba(0,0,0,0.05);
                z-index: 999999; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 13px; color: #334155; overflow: hidden; user-select: none;
                transition: transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.3s;
            `;

            const stats = bank.getStats();
            div.innerHTML = `
                <div id="mfp-header" style="padding: 14px 16px; background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: white; cursor: move; display: flex; justify-content: space-between; align-items: center; border-radius: 15px 15px 0 0;">
                    <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px;">
                        <span style="font-size: 16px;">🧠</span><span>题库助手</span>
                    </div>
                    <div style="display: flex; gap: 6px;">
                        <button id="mfp-min" style="background: rgba(255,255,255,0.2); border: none; color: white; width: 24px; height: 24px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; justify-content: center;">─</button>
                        <button id="mfp-close" style="background: rgba(255,255,255,0.2); border: none; color: white; width: 24px; height: 24px; border-radius: 6px; cursor: pointer; font-size: 12px; display: flex; align-items: center; justify-content: center;">✕</button>
                    </div>
                </div>
                <div id="mfp-body" style="padding: 16px;">
                    <div id="mfp-status" style="background: #f1f5f9; border-radius: 10px; padding: 10px 12px; margin-bottom: 14px; font-size: 12px; color: #475569; display: flex; justify-content: space-between; align-items: center;">
                        <span>📚 题库: <strong id="mfp-count" style="color: #3b82f6;">${stats.total}</strong> 题</span>
                        <span style="font-size: 11px; color: #94a3b8;">☁️ 云端</span>
                    </div>
                    <div style="display: flex; flex-direction: column; gap: 8px;">
                        <button id="mfp-capture" style="width: 100%; padding: 10px; border: none; border-radius: 10px; background: #3b82f6; color: white; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 2px 8px rgba(59,130,246,0.3);">📥 抓取当前页答案</button>
                        <button id="mfp-harvest" style="width: 100%; padding: 10px; border: none; border-radius: 10px; background: #0ea5e9; color: white; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 2px 8px rgba(14,165,233,0.3);">📚 抓取整门课程</button>
                        <button id="mfp-answer" style="width: 100%; padding: 10px; border: none; border-radius: 10px; background: #10b981; color: white; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 2px 8px rgba(16,185,129,0.3);">▶️ 执行自动答题</button>
                        <button id="mfp-cloud" style="width: 100%; padding: 10px; border: none; border-radius: 10px; background: #8b5cf6; color: white; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 2px 8px rgba(139,92,246,0.3);">☁️ 同步云端题库</button>
                        <button id="mfp-manage" style="width: 100%; padding: 10px; border: 1px solid #e2e8f0; border-radius: 10px; background: white; color: #475569; font-size: 13px; font-weight: 500; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px;">📋 打开题库管理</button>
                    </div>
                    <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8; text-align: center; line-height: 1.5;">
                        自动检测: <span id="mfp-auto" style="color: #3b82f6; font-weight: 500;">等待中...</span>
                    </div>
                </div>
            `;

            document.body.appendChild(div);
            this.container = div;

            const header = div.querySelector('#mfp-header');
            header.addEventListener('mousedown', (e) => this.startDrag(e));

            div.querySelector('#mfp-min').onclick = () => this.toggleMinimize();
            div.querySelector('#mfp-close').onclick = () => this.hide();
            div.querySelector('#mfp-capture').onclick = () => Core.capture();
            div.querySelector('#mfp-harvest').onclick = () => Harvester.harvest();
            div.querySelector('#mfp-answer').onclick = () => Core.answer();
            div.querySelector('#mfp-cloud').onclick = () => CloudAPI.sync();
            div.querySelector('#mfp-manage').onclick = () => Manager.show();

            const pos = JSON.parse(localStorage.getItem('moodle_float_pos') || '{}');
            if (pos.top && pos.left) {
                div.style.top = pos.top + 'px'; div.style.left = pos.left + 'px'; div.style.right = 'auto';
            }
        },

        startDrag(e) {
            const div = this.container;
            this.dragOffset.x = e.clientX - div.offsetLeft;
            this.dragOffset.y = e.clientY - div.offsetTop;
            const onMove = (ev) => {
                let x = ev.clientX - this.dragOffset.x;
                let y = ev.clientY - this.dragOffset.y;
                x = Math.max(0, Math.min(window.innerWidth - div.offsetWidth, x));
                y = Math.max(0, Math.min(window.innerHeight - div.offsetHeight, y));
                div.style.left = x + 'px'; div.style.top = y + 'px'; div.style.right = 'auto';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                localStorage.setItem('moodle_float_pos', JSON.stringify({
                    top: parseInt(div.style.top), left: parseInt(div.style.left)
                }));
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        },

        toggleMinimize() {
            const body = this.container.querySelector('#mfp-body');
            const btn = this.container.querySelector('#mfp-min');
            if (this.isMinimized) {
                body.style.display = 'block'; btn.textContent = '─'; this.container.style.width = '220px';
            } else {
                body.style.display = 'none'; btn.textContent = '□'; this.container.style.width = 'auto';
            }
            this.isMinimized = !this.isMinimized;
        },

        hide() {
            if (!this.container) return;
            this.container.style.opacity = '0'; this.container.style.transform = 'scale(0.9)';
            setTimeout(() => { this.container.style.display = 'none'; this.createRestoreButton(); }, 300);
        },

        show() {
            if (!this.container) this.create();
            this.container.style.display = 'block';
            setTimeout(() => { this.container.style.opacity = '1'; this.container.style.transform = 'scale(1)'; }, 10);
            const restoreBtn = document.getElementById('mfp-restore');
            if (restoreBtn) restoreBtn.remove();
        },

        createRestoreButton() {
            if (document.getElementById('mfp-restore')) return;
            const btn = document.createElement('div');
            btn.id = 'mfp-restore';
            btn.style.cssText = `
                position: fixed; bottom: 20px; right: 20px; width: 48px; height: 48px;
                background: linear-gradient(135deg, #3b82f6, #2563eb); border-radius: 50%;
                box-shadow: 0 4px 16px rgba(59,130,246,0.4); display: flex; align-items: center;
                justify-content: center; cursor: pointer; z-index: 999999; font-size: 20px; color: white;
                transition: transform 0.2s;
            `;
            btn.innerHTML = '🧠'; btn.title = '显示题库助手';
            btn.onclick = () => { btn.remove(); this.show(); };
            btn.addEventListener('mouseenter', () => btn.style.transform = 'scale(1.1)');
            btn.addEventListener('mouseleave', () => btn.style.transform = 'scale(1)');
            document.body.appendChild(btn);
        },

        // 实际刷新逻辑，只做一次 DOM 查询与统计
        _refreshStatus() {
            const stats = bank.getStats();
            const countEl = document.getElementById('mfp-count');
            if (countEl) countEl.textContent = stats.total;
            const autoEl = document.getElementById('mfp-auto');
            if (autoEl) {
                const questions = Parser.getQuestions();
                if (questions.length === 0) { autoEl.textContent = '未检测到题目'; autoEl.style.color = '#94a3b8'; }
                else {
                    const hasFeedback = document.querySelector('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback');
                    autoEl.textContent = hasFeedback ? '检测到答案，可抓取' : '检测到题目，可答题';
                    autoEl.style.color = hasFeedback ? '#3b82f6' : '#10b981';
                }
            }
        },

        // 收割/抓取循环里每题都会调一次，节流到 2 秒一次
        scheduleUpdate() {
            if (this._statusTimer) return;
            this._statusTimer = setTimeout(() => {
                this._statusTimer = null;
                this._refreshStatus();
            }, 2000);
        },

        updateStatus() {
            this._refreshStatus();
        },

        showToast(msg, type = 'info') {
            const colors = { info: '#3b82f6', success: '#10b981', warning: '#f59e0b', error: '#ef4444' };

            // 只保留最新一条提示，避免多次作答时提示框层层叠加、看起来像是计数在累积
            document.querySelectorAll('.moodle-toast').forEach(t => t.remove());

            const toast = document.createElement('div');
            toast.className = 'moodle-toast';
            toast.style.cssText = `
                position: fixed; top: 20px; left: 50%; transform: translateX(-50%) translateY(-20px);
                background: ${colors[type] || colors.info}; color: white; padding: 12px 24px;
                border-radius: 10px; font-size: 14px; font-weight: 500; box-shadow: 0 8px 24px rgba(0,0,0,0.15);
                z-index: 9999999; opacity: 0; transition: all 0.3s ease; pointer-events: none; white-space: nowrap;
            `;
            toast.textContent = msg;
            document.body.appendChild(toast);

            requestAnimationFrame(() => {
                toast.style.opacity = '1';
                toast.style.transform = 'translateX(-50%) translateY(0)';
            });

            setTimeout(() => {
                toast.style.opacity = '0';
                toast.style.transform = 'translateX(-50%) translateY(-20px)';
                setTimeout(() => toast.remove(), 300);
            }, 3000);
        }
    };

    /* ==================== 题库管理面板 ==================== */
    const Manager = {
        show() {
            const existing = document.getElementById('moodle-manager');
            if (existing) { existing.remove(); return; }

            const stats = bank.getStats();
            const all = bank.getAll();

            const div = document.createElement('div');
            div.id = 'moodle-manager';
            div.style.cssText = `
                position: fixed; top: 0; left: 0; width: 100%; height: 100%;
                background: rgba(0,0,0,0.4); backdrop-filter: blur(4px); z-index: 9999999;
                display: flex; align-items: center; justify-content: center; animation: fadeIn 0.2s ease;
            `;

            div.innerHTML = `
                <div style="width: 760px; max-height: 90vh; background: white; border-radius: 16px; box-shadow: 0 25px 80px rgba(0,0,0,0.3); display: flex; flex-direction: column; overflow: hidden; animation: scaleIn 0.3s ease;">
                    <div style="padding: 20px 24px; border-bottom: 1px solid #e2e8f0; background: #f8fafc; display: flex; justify-content: space-between; align-items: center;">
                        <div>
                            <h3 style="margin: 0; font-size: 18px; color: #0f172a;">📋 题库管理</h3>
                            <p style="margin: 4px 0 0; font-size: 12px; color: #64748b;">共 ${stats.total} 题</p>
                        </div>
                        <button id="mm-close" style="background: #f1f5f9; border: none; width: 32px; height: 32px; border-radius: 8px; cursor: pointer; color: #64748b; font-size: 16px;">✕</button>
                    </div>
                    <div style="padding: 16px 24px; background: #f1f5f9; display: flex; gap: 10px; border-bottom: 1px solid #e2e8f0; flex-wrap: wrap;">
                        <button id="mm-cloud" style="padding: 8px 16px; background: #8b5cf6; color: white; border: none; border-radius: 8px; font-size: 13px; cursor: pointer; font-weight: 500;">☁️ 同步云端</button>
                        <input type="file" id="mm-import-file" accept=".json" style="display: none;">
                        <button id="mm-import-btn" style="padding: 8px 16px; background: #f59e0b; color: white; border: none; border-radius: 8px; font-size: 13px; cursor: pointer; font-weight: 500;">📁 导入 JSON</button>
                    </div>
                    <div style="padding: 12px 24px; background: #f0f9ff; border-bottom: 1px solid #bae6fd;">
                        <div style="display: flex; align-items: center; gap: 10px;">
                            <span style="font-size: 14px;">🔍</span>
                            <input type="text" id="mm-search" placeholder="搜索题干或答案..." style="flex: 1; padding: 8px 12px; border: 1px solid #7dd3fc; border-radius: 8px; font-size: 13px; outline: none;">
                            <span id="mm-search-count" style="font-size: 12px; color: #0369a1; min-width: 60px; text-align: right;">共 ${all.length} 题</span>
                        </div>
                    </div>
                    <div id="mm-list" style="overflow-y: auto; padding: 16px 24px; flex: 1; background: #fafafa;"></div>
                </div>
            `;

            document.body.appendChild(div);

            const listContainer = div.querySelector('#mm-list');
            const searchCount = div.querySelector('#mm-search-count');
            const searchInput = div.querySelector('#mm-search');

            // 分片渲染：先画前 50 条立即打开，剩余逐帧追加，避免一次渲染几千题造成长时间卡顿
            const renderChunk = (items, startIdx, container) => {
                const html = items.map((q, i) => {
                    const idx = startIdx + i;
                    const titleEsc = q.title.toLowerCase().replace(/"/g, '&quot;');
                    const answersEsc = q.answers.join(' ').toLowerCase().replace(/"/g, '&quot;');
                    return `
                        <div class="mm-item" data-title="${titleEsc}" data-answers="${answersEsc}" style="margin-bottom: 12px; padding: 14px; background: white; border-radius: 10px; border-left: 4px solid #3b82f6; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
                            <div style="font-weight: 600; color: #1e293b; font-size: 13px; line-height: 1.6; margin-bottom: 8px;">${idx+1}. ${q.title}</div>
                            ${q.type === 'multianswer' ? `
                                <div style="font-size: 12px; color: #64748b; margin-bottom: 6px; background: #f8fafc; padding: 6px 10px; border-radius: 6px;">
                                    ${q.answers.map((a, j) => `<span style="display: inline-block; margin-right: 12px; color: #10b981; font-weight: 600;">空${j+1}: ${a}</span>`).join('')}
                                </div>
                            ` : q.type === 'ddmatch' ? `
                                <div style="font-size: 12px; color: #64748b; margin-bottom: 6px; background: #f8fafc; padding: 6px 10px; border-radius: 6px;">
                                    ${q.options.map((o, j) => `<span style="display: inline-block; margin-right: 12px;"><span style="color: #475569;">${o}</span> → <span style="color: #10b981; font-weight: 600;">${q.answers[j] || '?'}</span></span>`).join('')}
                                </div>
                            ` : `
                                <div style="font-size: 12px; color: #64748b; margin-bottom: 6px; background: #f8fafc; padding: 6px 10px; border-radius: 6px;">
                                    ${q.options.map((o, j) => `<span style="display: inline-block; margin-right: 12px; ${q.answers.includes(o) ? 'color:#10b981; font-weight:600;' : ''}">${String.fromCharCode(97+j)}. ${o}</span>`).join('')}
                                </div>
                            `}
                            <div style="display: flex; justify-content: space-between; align-items: center;">
                                <span style="font-size: 12px; color: #10b981; font-weight: 600;">✓ ${q.answers.join('、')}</span>
                                <span style="font-size: 11px; color: #94a3b8;">${q.qid ? 'qid:' + q.qid + ' · ' : ''}${new Date(q.time).toLocaleDateString()}</span>
                            </div>
                        </div>`;
                }).join('');
                const tpl = document.createElement('template');
                tpl.innerHTML = html;
                container.appendChild(tpl.content);
            };

            if (all.length === 0) {
                listContainer.innerHTML = '<div style="text-align: center; padding: 60px; color: #94a3b8;"><div style="font-size: 48px; margin-bottom: 16px;">📭</div><p>题库为空</p><p style="font-size: 13px;">在显示答案的页面点击"抓取当前页答案"即可收录</p></div>';
            } else {
                const FIRST = 50, CHUNK = 120;
                let rendered = 0;
                renderChunk(all.slice(0, FIRST), 0, listContainer);
                rendered = Math.min(FIRST, all.length);
                while (rendered < all.length) {
                    const slice = all.slice(rendered, rendered + CHUNK);
                    renderChunk(slice, rendered, listContainer);
                    rendered += slice.length;
                }
            }

            div.querySelector('#mm-close').onclick = () => div.remove();
            div.onclick = (e) => { if (e.target === div) div.remove(); };

            // 搜索防抖：题库大时 querySelectorAll + display 改写给主线程压力很大
            let searchTimer = null;
            searchInput.addEventListener('input', (e) => {
                const keyword = e.target.value.trim().toLowerCase();
                if (searchTimer) clearTimeout(searchTimer);
                searchTimer = setTimeout(() => {
                    const items = listContainer.querySelectorAll('.mm-item');
                    let visible = 0;
                    items.forEach(item => {
                        const title = item.getAttribute('data-title') || '';
                        const answers = item.getAttribute('data-answers') || '';
                        if (!keyword || title.includes(keyword) || answers.includes(keyword)) {
                            item.style.display = 'block'; visible++;
                        } else {
                            item.style.display = 'none';
                        }
                    });
                    searchCount.textContent = `显示 ${visible} 题`;
                }, 150);
            });

            div.querySelector('#mm-cloud').onclick = () => CloudAPI.sync();

            div.querySelector('#mm-import-btn').onclick = () => div.querySelector('#mm-import-file').click();
            div.querySelector('#mm-import-file').onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = (ev) => {
                    try {
                        const data = JSON.parse(ev.target.result);
                        const result = bank.import(JSON.stringify(data), 'merge');
                        if (result.success) {
                            FloatWindow.showToast(`导入成功：${result.count} 题`, 'success');
                            div.remove(); Manager.show();
                        }
                    } catch (err) {
                        FloatWindow.showToast('JSON 解析失败', 'error');
                    }
                };
                reader.readAsText(file);
                e.target.value = '';
            };
        }
    };

    /* ==================== 初始化 ==================== */
    function init() {
        const style = document.createElement('style');
        style.textContent = `
            @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes scaleIn { from { opacity: 0; transform: scale(0.95); } to { opacity: 1; transform: scale(1); } }
        `;
        document.head.appendChild(style);

        FloatWindow.create();
        bank.migrateKeys();
        FloatWindow.updateStatus();

        const questions = Parser.getQuestions();
        if (questions.length > 0) {
            const hasFeedback = document.querySelector('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback');
            hadFeedbackOnLoad = !!hasFeedback;
            if (hasFeedback) {
                setTimeout(() => { Core.capture(); FloatWindow.updateStatus(); }, 1500);
            } else {
                setTimeout(() => { Core.answer(); FloatWindow.updateStatus(); }, 2000);
            }
        }

        // 防抖保存兜底：页面关闭/刷新前确保数据已落盘，避免收割中途丢数据
        window.addEventListener('beforeunload', () => {
            if (bank && bank.data) {
                try { GM_setValue(bank.storageKey, JSON.stringify(bank.data)); } catch (e) {}
            }
        });

        // 节流 + 缩小监听范围：原实现在整个 document 上 subtree:true/childList:true，
        // 自动答题每次点选/改样式都会触发并全文档 querySelector，题量大时明显卡顿。
        let observerTimer = null;
        let feedbackCheckTimer = null;
        new MutationObserver((mutations) => {
            if (location.href !== lastUrl) {
                lastUrl = location.href;
                QuizContext.refresh();
                hadFeedbackOnLoad = false;
                if (observerTimer) clearTimeout(observerTimer);
                observerTimer = setTimeout(() => {
                    observerTimer = null;
                    FloatWindow.scheduleUpdate();
                    const questions = Parser.getQuestions();
                    if (questions.length > 0) {
                        const hasFeedback = document.querySelector('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback');
                        hadFeedbackOnLoad = !!hasFeedback;
                        if (hasFeedback) {
                            setTimeout(() => Core.capture(), 1500);
                        } else {
                            setTimeout(() => Core.answer(), 2000);
                        }
                    }
                }, 2000);
                return;
            }

            if (hadFeedbackOnLoad || isCapturing) return;

            // 只有本次突变里出现了反馈/答案相关节点才值得扫描，
            // 普通的文本变化（例如输入框打字）直接跳过
            const hasFeedbackNode = mutations.some(m =>
                Array.from(m.addedNodes).some(n =>
                    n.nodeType === 1 && (
                        (n.matches && n.matches('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback')) ||
                        (n.querySelector && n.querySelector('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback'))
                    )
                )
            );
            if (!hasFeedbackNode) return;

            if (feedbackCheckTimer) clearTimeout(feedbackCheckTimer);
            feedbackCheckTimer = setTimeout(() => {
                feedbackCheckTimer = null;
                if (hadFeedbackOnLoad || isCapturing) return;
                const hasFeedback = document.querySelector('.rightanswer, .correct, .feedback, .grading, .feedbackspan, .specificfeedback');
                if (hasFeedback) {
                    hadFeedbackOnLoad = true;
                    setTimeout(() => {
                        Core.capture();
                        FloatWindow.scheduleUpdate();
                    }, 1500);
                }
            }, 300);
        }).observe(document.body || document.documentElement, {
            subtree: true,
            childList: true,
            // 只需要节点增删；attributes/characterData 变化对这里都是噪音
            attributes: false,
            characterData: false
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();