"use strict";
// Фоновый скрипт (background.ts -> background.js)
// Динамический MultiPV (1 / 3 / 5), расчёт премува (ponder) и мгновенная отмена устаревших задач
(() => {
    const extApi = (typeof browser !== "undefined" ? browser : chrome);
    const IS_MOBILE_BUILD = false;
    console.log("♟️ [Background] Запуск фонового скрипта (Dynamic MultiPV & Premove Engine)...");
    let stockfish = null;
    let isReady = false;
    let isUciOk = false;
    let currentMultiPV = IS_MOBILE_BUILD ? 1 : 3;
    let desiredMultiPV = currentMultiPV;
    // Массив кандидатов для MultiPV 1..5: { move, score, ponder }
    let completedDepth = 0;
    let completedCandidates = [];
    let activeDepth = 0;
    let activeDepthCandidates = [];
    let moveInfoMap = new Map();
    let isSearching = false;
    let currentSearch = null;
    let nextSearch = null;
    let staleBestmovesPending = 0;
    let wedgedWorkerTimer = null;
    const EMPTY_SEARCH_RESULT = {
        cancelled: false,
        moves: [],
        ponderMove: null,
        bestMove: null,
        bestScore: null
    };
    const CANCELLED_SEARCH_RESULT = {
        cancelled: true,
        moves: [],
        ponderMove: null,
        bestMove: null,
        bestScore: null
    };
    const ERROR_SEARCH_RESULT = {
        cancelled: true,
        timedOut: true,
        moves: [],
        ponderMove: null,
        bestMove: null,
        bestScore: null
    };
    function destroyWorker(worker) {
        if (!worker)
            return;
        worker.onmessage = null;
        worker.onerror = null;
        try {
            worker.terminate();
        }
        catch (_) { }
    }
    function initStockfish() {
        if (stockfish)
            return;
        try {
            const workerUrl = extApi.runtime.getURL(IS_MOBILE_BUILD ? "background/stockfish-19.js" : "background/stockfish-19-full.js");
            const worker = new Worker(workerUrl);
            stockfish = worker;
            isReady = false;
            isUciOk = false;
            worker.onerror = function (err) {
                if (worker !== stockfish)
                    return;
                console.error("❌ [Stockfish Worker Error]:", err);
                stockfish = null;
                isReady = false;
                isUciOk = false;
                staleBestmovesPending = 0;
                if (wedgedWorkerTimer) {
                    clearTimeout(wedgedWorkerTimer);
                    wedgedWorkerTimer = null;
                }
                destroyWorker(worker);
                if (currentSearch) {
                    finishCurrentSearch({ ...ERROR_SEARCH_RESULT });
                }
                if (nextSearch) {
                    const pending = nextSearch;
                    nextSearch = null;
                    pending.resolve({ ...ERROR_SEARCH_RESULT });
                }
            };
            worker.onmessage = function (event) {
                if (worker !== stockfish)
                    return;
                const line = typeof event.data === "string" ? event.data : "";
                if (line.startsWith("id name")) {
                    console.log("♟️ [Engine Identification]:", line);
                }
                if (line === "uciok") {
                    if (!isUciOk) {
                        isUciOk = true;
                        currentMultiPV = desiredMultiPV;
                        if (IS_MOBILE_BUILD) {
                            // Оптимизация параметров WASM-движка под мобильные процессоры
                            worker.postMessage("setoption name Threads value 1");
                            worker.postMessage("setoption name Hash value 16");
                            worker.postMessage("setoption name Ponder value false");
                            worker.postMessage("setoption name Move Overhead value 10");
                        }
                        worker.postMessage(`setoption name MultiPV value ${currentMultiPV}`);
                        worker.postMessage("isready");
                    }
                }
                if (line === "readyok") {
                    isReady = true;
                    if (IS_MOBILE_BUILD) {
                        console.log(`✅ [Stockfish 19 Lite WASM Mobile] Оптимизирован под мобильный процессор и готов! MultiPV = ${currentMultiPV}`);
                    }
                    else {
                        console.log(`✅ [Stockfish 19 FULL NNUE] Готов! MultiPV = ${currentMultiPV}`);
                    }
                    if (nextSearch && !isSearching && staleBestmovesPending === 0) {
                        const next = nextSearch;
                        nextSearch = null;
                        startSearch(next.fen, next.options, next.resolve);
                    }
                }
                // Если ждём запоздавший bestmove от принудительно сброшенного расчёта — не смешиваем его с новым
                if (staleBestmovesPending > 0) {
                    if (line.startsWith("bestmove")) {
                        staleBestmovesPending = Math.max(0, staleBestmovesPending - 1);
                        if (staleBestmovesPending === 0) {
                            if (wedgedWorkerTimer) {
                                clearTimeout(wedgedWorkerTimer);
                                wedgedWorkerTimer = null;
                            }
                            if (nextSearch && stockfish && isReady && !isSearching) {
                                const next = nextSearch;
                                nextSearch = null;
                                startSearch(next.fen, next.options, next.resolve);
                            }
                        }
                    }
                    return;
                }
                // Универсальный парсинг линий MultiPV (1..5) + второго хода (ponder / премув) с учётом глубины
                if (line.includes("multipv ") || (currentMultiPV === 1 && line.startsWith("info ") && /\bscore\b/.test(line))) {
                    const mpvMatch = line.match(/\bmultipv\s+(\d+)/);
                    const idx = mpvMatch ? parseInt(mpvMatch[1], 10) - 1 : 0;
                    if (idx >= 0 && idx < currentMultiPV) {
                        const depthMatch = line.match(/\bdepth\s+(\d+)/);
                        const depth = depthMatch ? parseInt(depthMatch[1], 10) : activeDepth;
                        const isBound = /\b(lowerbound|upperbound)\b/.test(line);
                        const cpMatch = line.match(/\bscore\s+cp\s+(-?\d+)/);
                        const mateMatch = line.match(/\bscore\s+mate\s+(-?\d+)/);
                        let parsedScore = null;
                        if (cpMatch) {
                            parsedScore = { type: "cp", value: parseInt(cpMatch[1], 10) };
                        }
                        else if (mateMatch) {
                            parsedScore = { type: "mate", value: parseInt(mateMatch[1], 10) };
                        }
                        const pvMatch = line.match(/\bpv\s+(.+)$/);
                        let newMove = null;
                        let parsedPonder = null;
                        if (pvMatch) {
                            const pvMoves = pvMatch[1].trim().split(/\s+/);
                            if (pvMoves[0] && pvMoves[0] !== "(none)") {
                                newMove = pvMoves[0];
                                if (pvMoves[1] && pvMoves[1] !== "(none)") {
                                    parsedPonder = pvMoves[1];
                                }
                            }
                        }
                        if (depth > activeDepth) {
                            // Не сбрасываем активный слой, если на новой глубине пока прилетел только промежуточный bound без полного хода
                            if (!isBound || activeDepth === 0) {
                                const activeValid = activeDepthCandidates.filter((c) => c && c.move && !c.isBound).length;
                                const completedValid = completedCandidates.filter((c) => c && c.move && !c.isBound).length;
                                if (activeValid > 0 && (activeValid >= completedValid || completedValid === 0)) {
                                    completedCandidates = activeDepthCandidates.map((c) => (c ? { ...c } : null));
                                    completedDepth = activeDepth;
                                }
                                activeDepth = depth;
                                activeDepthCandidates = [];
                            }
                        }
                        const prevInfo = newMove ? moveInfoMap.get(newMove) : null;
                        const prevExactScore = prevInfo?.exactScore || null;
                        const prevExactDepth = prevInfo?.exactDepth || 0;
                        if (newMove) {
                            const nextExactScore = (!isBound && parsedScore) ? parsedScore : prevExactScore;
                            const nextExactDepth = (!isBound && parsedScore) ? depth : prevExactDepth;
                            if (!prevInfo || depth > prevInfo.depth || (depth === prevInfo.depth && (!isBound || prevInfo.isBound))) {
                                const useExactFallback = Boolean(isBound && prevExactScore);
                                moveInfoMap.set(newMove, {
                                    move: newMove,
                                    score: (!isBound && parsedScore) ? parsedScore : (prevExactScore || parsedScore || prevInfo?.score || null),
                                    ponder: parsedPonder || (prevInfo ? prevInfo.ponder : null),
                                    depth: useExactFallback ? prevExactDepth : depth,
                                    isBound: useExactFallback ? false : isBound,
                                    exactScore: nextExactScore,
                                    exactDepth: nextExactDepth
                                });
                            }
                            else if (!isBound && parsedScore && depth >= prevExactDepth) {
                                moveInfoMap.set(newMove, {
                                    ...prevInfo,
                                    exactScore: parsedScore,
                                    exactDepth: depth
                                });
                            }
                        }
                        if (depth === activeDepth) {
                            let candidate = activeDepthCandidates[idx];
                            if (!candidate) {
                                candidate = { move: null, score: null, ponder: null, depth, isBound };
                                activeDepthCandidates[idx] = candidate;
                            }
                            const moveInfo = newMove ? moveInfoMap.get(newMove) : null;
                            const knownExactScore = moveInfo?.exactScore || null;
                            const knownExactDepth = moveInfo?.exactDepth || depth;
                            if (!isBound && parsedScore) {
                                candidate.score = parsedScore;
                                candidate.isBound = false;
                                candidate.depth = depth;
                            }
                            else if (!candidate.score) {
                                if (knownExactScore) {
                                    candidate.score = knownExactScore;
                                    candidate.isBound = false;
                                    candidate.depth = knownExactDepth;
                                }
                                else {
                                    candidate.score = parsedScore || null;
                                    candidate.isBound = Boolean(isBound);
                                    candidate.depth = depth;
                                }
                            }
                            if (newMove && (!isBound || !candidate.move)) {
                                const moveChanged = candidate.move !== newMove;
                                candidate.move = newMove;
                                if (moveChanged && isBound) {
                                    if (knownExactScore) {
                                        candidate.score = knownExactScore;
                                        candidate.isBound = false;
                                        candidate.depth = knownExactDepth;
                                    }
                                    else if (parsedScore) {
                                        candidate.score = parsedScore;
                                        candidate.isBound = true;
                                        candidate.depth = depth;
                                    }
                                }
                                if (parsedPonder) {
                                    candidate.ponder = parsedPonder;
                                }
                                else if (moveChanged || !isBound) {
                                    candidate.ponder = moveInfo?.ponder || null;
                                }
                            }
                            const validCount = activeDepthCandidates.filter((c) => c && c.move && !c.isBound).length;
                            const completedCount = completedCandidates.filter((c) => c && c.move && !c.isBound).length;
                            if (!isBound && (validCount >= currentMultiPV || (validCount >= completedCount && idx + 1 >= currentMultiPV))) {
                                completedCandidates = activeDepthCandidates.map((c) => (c ? { ...c } : null));
                                completedDepth = activeDepth;
                            }
                        }
                    }
                }
                // Завершение анализа позиции
                if (line.startsWith("bestmove")) {
                    if (!currentSearch)
                        return;
                    const parts = line.trim().split(/\s+/);
                    const bestFromLine = parts[1] && parts[1] !== "(none)" ? parts[1] : null;
                    const ponderFromLine = (parts[2] === "ponder" && parts[3] && parts[3] !== "(none)") ? parts[3] : null;
                    const moves = buildMovesResult(bestFromLine, ponderFromLine);
                    const ponderMove = (moves[0]?.move === bestFromLine ? (ponderFromLine || moves[0]?.ponder) : moves[0]?.ponder) || ponderFromLine || null;
                    console.log(`🎯 [Stockfish PV=${currentMultiPV}] Ходы:`, moves.map((m) => m.move).join(", "), "| Премув:", ponderMove);
                    finishCurrentSearch({
                        cancelled: false,
                        moves,
                        ponderMove,
                        bestMove: moves[0]?.move || null,
                        bestScore: moves[0]?.score || null
                    });
                }
            };
            worker.postMessage("uci");
        }
        catch (err) {
            console.error("❌ Ошибка при создании Worker Stockfish:", err);
            stockfish = null;
            isReady = false;
            isUciOk = false;
        }
    }
    function buildMovesResult(fallbackBest, fallbackPonder = null) {
        const result = [];
        const seen = new Set();
        // 1. Сначала берём точные (не bound) кандидаты текущей глубины
        for (let i = 0; i < activeDepthCandidates.length && result.length < currentMultiPV; i++) {
            const item = activeDepthCandidates[i];
            if (item && !item.isBound && item.move && item.move !== "(none)" && !seen.has(item.move)) {
                seen.add(item.move);
                result.push({
                    move: item.move,
                    score: item.score ? { ...item.score } : null,
                    ponder: item.ponder || null,
                    _depth: item.depth || activeDepth,
                    _isBound: false
                });
            }
        }
        // 2. Добираем недостающие слоты точными кандидатами с последней завершённой глубины
        for (let i = 0; i < completedCandidates.length && result.length < currentMultiPV; i++) {
            const item = completedCandidates[i];
            if (item && !item.isBound && item.move && item.move !== "(none)" && !seen.has(item.move)) {
                seen.add(item.move);
                result.push({
                    move: item.move,
                    score: item.score ? { ...item.score } : null,
                    ponder: item.ponder || null,
                    _depth: item.depth || completedDepth,
                    _isBound: false
                });
            }
        }
        // 3. Только если всё ещё не хватает ходов — используем промежуточные bound-кандидаты как запасной вариант
        for (let i = 0; i < activeDepthCandidates.length && result.length < currentMultiPV; i++) {
            const item = activeDepthCandidates[i];
            if (item && item.move && item.move !== "(none)" && !seen.has(item.move)) {
                seen.add(item.move);
                result.push({
                    move: item.move,
                    score: item.score ? { ...item.score } : null,
                    ponder: item.ponder || null,
                    _depth: item.depth || activeDepth,
                    _isBound: Boolean(item.isBound)
                });
            }
        }
        if (fallbackBest && fallbackBest !== "(none)") {
            const existingIdx = result.findIndex((m) => m.move === fallbackBest);
            if (existingIdx > 0) {
                const [bestItem] = result.splice(existingIdx, 1);
                result.unshift(bestItem);
            }
            else if (existingIdx === -1) {
                const info = moveInfoMap.get(fallbackBest);
                result.unshift({
                    move: fallbackBest,
                    score: info?.score ? { ...info.score } : null,
                    ponder: fallbackPonder || info?.ponder || null,
                    _depth: info?.depth || activeDepth,
                    _isBound: Boolean(info?.isBound)
                });
                if (result.length > currentMultiPV) {
                    result.length = currentMultiPV;
                }
            }
            if (result[0] && result[0].move === fallbackBest && fallbackPonder) {
                result[0].ponder = fallbackPonder;
            }
        }
        // Согласование оценок при смешивании незавершённой новой глубины со старой или bound-оценками:
        // ход более низкого ранга со старой глубины / bound не может иметь cp-оценку выше хода более высокого ранга
        for (let i = 1; i < result.length; i++) {
            const prev = result[i - 1];
            const curr = result[i];
            if (prev.score &&
                curr.score &&
                prev.score.type === "cp" &&
                curr.score.type === "cp" &&
                (curr._depth < prev._depth || curr._isBound) &&
                curr.score.value > prev.score.value) {
                curr.score = { type: "cp", value: prev.score.value };
            }
        }
        return result.map(({ move, score, ponder }) => ({ move, score, ponder }));
    }
    initStockfish();
    if (self.OpeningBook) {
        self.OpeningBook.init();
    }
    function scheduleEmergencyReset(searchState) {
        if (!searchState || searchState.emergencyTimer)
            return;
        searchState.emergencyTimer = setTimeout(() => {
            if (currentSearch === searchState) {
                staleBestmovesPending++;
                if (wedgedWorkerTimer)
                    clearTimeout(wedgedWorkerTimer);
                wedgedWorkerTimer = setTimeout(() => {
                    if (staleBestmovesPending > 0) {
                        console.warn("⚠️ [Stockfish] Воркер завис окончательно, перезапускаем...");
                        const hungWorker = stockfish;
                        stockfish = null;
                        isReady = false;
                        isUciOk = false;
                        staleBestmovesPending = 0;
                        wedgedWorkerTimer = null;
                        destroyWorker(hungWorker);
                        if (nextSearch) {
                            initStockfish();
                            if (!stockfish && nextSearch) {
                                const pending = nextSearch;
                                nextSearch = null;
                                pending.resolve({ ...ERROR_SEARCH_RESULT });
                            }
                        }
                    }
                }, 2500);
                const moves = buildMovesResult(null);
                const ponderMove = moves[0]?.ponder || null;
                finishCurrentSearch({
                    cancelled: false,
                    moves,
                    ponderMove,
                    bestMove: moves[0]?.move || null,
                    bestScore: moves[0]?.score || null
                });
            }
        }, 800);
    }
    function startSearch(fen, options, resolve) {
        if (!stockfish || !isReady) {
            if (nextSearch) {
                nextSearch.resolve({ ...CANCELLED_SEARCH_RESULT });
            }
            nextSearch = { fen, options, resolve };
            initStockfish();
            if (!stockfish && nextSearch) {
                const pending = nextSearch;
                nextSearch = null;
                pending.resolve({ ...ERROR_SEARCH_RESULT });
            }
            return;
        }
        isSearching = true;
        completedDepth = 0;
        completedCandidates = [];
        activeDepth = 0;
        activeDepthCandidates = [];
        moveInfoMap = new Map();
        const movetime = options.movetime || null;
        const depth = options.depth || null;
        const noTimeout = Boolean(options.noTimeout);
        const requestedPV = Math.max(1, Math.min(5, options.multiPV || desiredMultiPV));
        desiredMultiPV = requestedPV;
        if (requestedPV !== currentMultiPV) {
            currentMultiPV = requestedPV;
            stockfish.postMessage(`setoption name MultiPV value ${currentMultiPV}`);
        }
        const searchState = {
            fen,
            options,
            resolve,
            timer: null,
            emergencyTimer: null,
            stopSent: false,
            cancelled: false
        };
        if (!noTimeout) {
            const waitLimit = movetime
                ? Math.max(4500, movetime + 4000)
                : (depth ? Math.max(12000, depth * 800) : 15000);
            searchState.timer = setTimeout(() => {
                if (currentSearch === searchState && !searchState.stopSent) {
                    console.warn("⚠️ [Stockfish] Лимит ожидания, отправляем stop:", fen);
                    searchState.stopSent = true;
                    if (stockfish) {
                        stockfish.postMessage("stop");
                    }
                    scheduleEmergencyReset(searchState);
                }
            }, waitLimit);
        }
        currentSearch = searchState;
        const uciBaseFen = typeof options.uciBaseFen === "string" ? options.uciBaseFen.trim() : "";
        const uciMoves = Array.isArray(options.uciMoves) ? options.uciMoves : [];
        if (uciBaseFen && uciMoves.length > 0) {
            stockfish.postMessage(`position fen ${uciBaseFen} moves ${uciMoves.join(" ")}`);
        }
        else {
            stockfish.postMessage(`position fen ${fen}`);
        }
        if (movetime && depth) {
            stockfish.postMessage(`go depth ${depth} movetime ${movetime}`);
        }
        else if (movetime) {
            stockfish.postMessage(`go movetime ${movetime}`);
        }
        else {
            stockfish.postMessage(`go depth ${depth || 14}`);
        }
    }
    function finishCurrentSearch(result) {
        if (currentSearch) {
            if (currentSearch.timer) {
                clearTimeout(currentSearch.timer);
            }
            if (currentSearch.emergencyTimer) {
                clearTimeout(currentSearch.emergencyTimer);
            }
            const cb = currentSearch.resolve;
            const wasCancelled = currentSearch.cancelled;
            currentSearch = null;
            isSearching = false;
            if (cb) {
                cb(wasCancelled ? { ...CANCELLED_SEARCH_RESULT } : result);
            }
        }
        else {
            isSearching = false;
        }
        // Запускаем самую свежую позицию из очереди, если она ждёт и движок свободен от старых хвостов
        if (nextSearch && stockfish && isReady && staleBestmovesPending === 0) {
            const next = nextSearch;
            nextSearch = null;
            startSearch(next.fen, next.options, next.resolve);
        }
    }
    const TABLEBASE_API_URL = "https://tablebase.lichess.ovh/standard";
    const TABLEBASE_DEFAULT_TIMEOUT_MS = 450;
    const TABLEBASE_CACHE_LIMIT = 256;
    const tablebaseCache = new Map();
    let tablebaseSeq = 0;
    let activeTablebaseController = null;
    function abortActiveTablebase() {
        if (activeTablebaseController) {
            try {
                activeTablebaseController.abort();
            }
            catch (_) { }
            activeTablebaseController = null;
        }
    }
    function countFenPieces(fen) {
        if (typeof fen !== "string")
            return 32;
        const boardPart = fen.trim().split(/\s+/)[0] || "";
        let count = 0;
        for (let i = 0; i < boardPart.length; i++) {
            const ch = boardPart[i];
            if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
                count++;
            }
        }
        return count;
    }
    function canProbeTablebase(fen) {
        if (typeof fen !== "string" || !fen.trim())
            return false;
        const parts = fen.trim().split(/\s+/);
        if (parts.length < 3)
            return false;
        if (parts[2] && parts[2] !== "-")
            return false;
        const halfMove = parseInt(parts[4] || "0", 10);
        if (!Number.isNaN(halfMove) && halfMove >= 70)
            return false;
        const pieces = countFenPieces(fen);
        return pieces >= 3 && pieces <= 7;
    }
    function getTablebaseCacheKey(fen) {
        return fen.trim().split(/\s+/).slice(0, 4).join(" ");
    }
    function tablebaseMoveToScore(move) {
        if (move.checkmate) {
            return { type: "mate", value: 1 };
        }
        if (move.stalemate || move.insufficient_material) {
            return { type: "cp", value: 0 };
        }
        // Для ничьих по правилу 50 ходов (blessed-loss / cursed-win) не показываем ложный мат из dtm
        if (move.category === "blessed-loss" || move.category === "maybe-loss") {
            return { type: "cp", value: 40 };
        }
        if (move.category === "draw") {
            return { type: "cp", value: 0 };
        }
        if (move.category === "cursed-win" || move.category === "maybe-win") {
            return { type: "cp", value: -40 };
        }
        if (typeof move.dtm === "number" && move.dtm !== 0) {
            // dtm в ответе Lichess указан с позиции соперника после нашего хода:
            // отрицательный dtm = мы ставим мат в ceil((|dtm| + 1) / 2) ходов
            if (move.dtm < 0) {
                return { type: "mate", value: Math.max(1, Math.ceil((Math.abs(move.dtm) + 1) / 2)) };
            }
            return { type: "mate", value: -Math.max(1, Math.ceil(move.dtm / 2)) };
        }
        const dtzAbs = Math.min(100, Math.abs(typeof move.dtz === "number" ? move.dtz : 0));
        switch (move.category) {
            case "loss":
                return { type: "cp", value: Math.max(1200, 2500 - dtzAbs * 10) };
            case "win":
                return { type: "cp", value: -Math.max(1200, 2500 - dtzAbs * 10) };
            default:
                return { type: "cp", value: 0 };
        }
    }
    async function lookupTablebase(fen, maxMoves, timeoutMs = TABLEBASE_DEFAULT_TIMEOUT_MS) {
        if (typeof fetch !== "function")
            return null;
        const cacheKey = getTablebaseCacheKey(fen);
        const cached = tablebaseCache.get(cacheKey);
        if (cached) {
            return cached.slice(0, Math.max(1, maxMoves));
        }
        const effectiveTimeout = Math.max(120, Math.min(2000, Math.round(timeoutMs || TABLEBASE_DEFAULT_TIMEOUT_MS)));
        abortActiveTablebase();
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        activeTablebaseController = controller;
        const timeoutId = controller ? setTimeout(() => controller.abort(), effectiveTimeout) : null;
        try {
            const url = `${TABLEBASE_API_URL}?fen=${encodeURIComponent(fen.trim())}`;
            const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
            if (!res.ok)
                return null;
            const data = (await res.json());
            if (!data || !Array.isArray(data.moves) || data.moves.length === 0) {
                return null;
            }
            const candidates = data.moves
                .filter((m) => m && typeof m.uci === "string" && m.uci.length >= 4)
                .map((m) => ({
                move: m.uci,
                score: tablebaseMoveToScore(m),
                ponder: null
            }));
            if (candidates.length === 0)
                return null;
            if (tablebaseCache.size >= TABLEBASE_CACHE_LIMIT) {
                const oldestKey = tablebaseCache.keys().next().value;
                if (oldestKey !== undefined)
                    tablebaseCache.delete(oldestKey);
            }
            tablebaseCache.set(cacheKey, candidates);
            return candidates.slice(0, Math.max(1, maxMoves));
        }
        catch (_) {
            return null;
        }
        finally {
            if (timeoutId !== null)
                clearTimeout(timeoutId);
            if (activeTablebaseController === controller) {
                activeTablebaseController = null;
            }
        }
    }
    function cancelStockfishSearch() {
        if (nextSearch) {
            nextSearch.resolve({ ...CANCELLED_SEARCH_RESULT });
            nextSearch = null;
        }
        if (currentSearch) {
            currentSearch.cancelled = true;
            if (!currentSearch.stopSent && stockfish) {
                currentSearch.stopSent = true;
                stockfish.postMessage("stop");
            }
            scheduleEmergencyReset(currentSearch);
        }
    }
    function stopActiveSearch() {
        tablebaseSeq++;
        abortActiveTablebase();
        cancelStockfishSearch();
    }
    function calculateMove(fen, options = {}) {
        return new Promise(async (resolve) => {
            const reqSeq = ++tablebaseSeq;
            abortActiveTablebase();
            if (typeof fen !== "string" || !fen.trim()) {
                resolve({ ...EMPTY_SEARCH_RESULT });
                return;
            }
            // Немедленно прерываем устаревший расчёт Stockfish, чтобы не жечь CPU во время ожидания книги/эндшпильной базы
            cancelStockfishSearch();
            const requestedPV = Math.max(1, Math.min(5, options.multiPV || desiredMultiPV));
            let bookMoves = [];
            let bookSource = "";
            if (!options.skipBook) {
                if (options.preferCaroKann && self.OpeningBook && typeof self.OpeningBook.lookupCaroKann === "function") {
                    bookMoves = self.OpeningBook.lookupCaroKann(fen, requestedPV);
                    if (bookMoves.length > 0)
                        bookSource = "CaroKann";
                }
                if (bookMoves.length === 0 && self.OpeningBook) {
                    if (!self.OpeningBook.isLoaded() && typeof self.OpeningBook.init === "function") {
                        await self.OpeningBook.init();
                        if (reqSeq !== tablebaseSeq) {
                            resolve({ ...CANCELLED_SEARCH_RESULT });
                            return;
                        }
                    }
                    if (self.OpeningBook.isLoaded()) {
                        bookMoves = self.OpeningBook.lookup(fen, requestedPV);
                        if (bookMoves.length > 0)
                            bookSource = "OpeningBook";
                    }
                }
            }
            if (bookMoves.length > 0) {
                console.log(`📖 [${bookSource} PV=${requestedPV}] Ходы:`, bookMoves.map((m) => m.move).join(", "));
                resolve({
                    cancelled: false,
                    fromBook: true,
                    moves: bookMoves,
                    ponderMove: null,
                    bestMove: bookMoves[0].move,
                    bestScore: null
                });
                return;
            }
            if (!options.skipBook && !options.skipTablebase && canProbeTablebase(fen)) {
                const tbMoves = await lookupTablebase(fen, requestedPV, options.tablebaseTimeoutMs);
                if (reqSeq !== tablebaseSeq) {
                    resolve({ ...CANCELLED_SEARCH_RESULT });
                    return;
                }
                if (tbMoves && tbMoves.length > 0) {
                    cancelStockfishSearch();
                    console.log(`📚 [Syzygy Tablebase PV=${requestedPV}] Ходы:`, tbMoves.map((m) => m.move).join(", "));
                    resolve({
                        cancelled: false,
                        fromTablebase: true,
                        moves: tbMoves,
                        ponderMove: null,
                        bestMove: tbMoves[0].move,
                        bestScore: tbMoves[0].score
                    });
                    return;
                }
            }
            initStockfish();
            if (!stockfish) {
                resolve({ ...ERROR_SEARCH_RESULT });
                return;
            }
            if (!isReady || staleBestmovesPending > 0) {
                if (nextSearch) {
                    nextSearch.resolve({ ...CANCELLED_SEARCH_RESULT });
                }
                nextSearch = { fen, options, resolve };
                return;
            }
            if (!isSearching) {
                startSearch(fen, options, resolve);
                return;
            }
            // Движок занят предыдущей задачей: помечаем её отменённой и прерываем!
            if (currentSearch) {
                currentSearch.cancelled = true;
                if (!currentSearch.stopSent) {
                    currentSearch.stopSent = true;
                    stockfish.postMessage("stop");
                }
                scheduleEmergencyReset(currentSearch);
            }
            if (nextSearch) {
                nextSearch.resolve({ ...CANCELLED_SEARCH_RESULT });
            }
            nextSearch = { fen, options, resolve };
        });
    }
    // Связь через sendMessage
    extApi.runtime.onMessage.addListener((rawRequest, _sender, sendResponse) => {
        if (!rawRequest || typeof rawRequest !== "object")
            return false;
        const request = rawRequest;
        if (request.type === "ANALYZE_POSITION") {
            const req = request;
            calculateMove(req.fen, {
                uciBaseFen: req.uciBaseFen || null,
                uciMoves: Array.isArray(req.uciMoves) ? req.uciMoves : null,
                depth: req.depth,
                movetime: req.movetime,
                noTimeout: Boolean(req.noTimeout),
                multiPV: req.multiPV,
                preferCaroKann: Boolean(req.preferCaroKann),
                skipBook: Boolean(req.skipBook),
                skipTablebase: Boolean(req.skipTablebase),
                tablebaseTimeoutMs: req.tablebaseTimeoutMs
            }).then((res) => {
                try {
                    sendResponse(res);
                }
                catch (_) { }
            });
            return true;
        }
        if (request.type === "STOP_ANALYSIS") {
            stopActiveSearch();
            try {
                sendResponse({ ok: true });
            }
            catch (_) { }
            return false;
        }
        if (request.type === "SET_MULTIPV") {
            const req = request;
            const pv = Math.max(1, Math.min(5, req.multiPV || (IS_MOBILE_BUILD ? 1 : 3)));
            desiredMultiPV = pv;
            initStockfish();
            if (stockfish && isReady && !isSearching && staleBestmovesPending === 0 && pv !== currentMultiPV) {
                currentMultiPV = pv;
                stockfish.postMessage(`setoption name MultiPV value ${currentMultiPV}`);
            }
            try {
                sendResponse({ ok: true, multiPV: pv });
            }
            catch (_) { }
            return false;
        }
    });
    // Обработчик клика по иконке пешки на панели инструментов браузера
    const actionApi = extApi.action || extApi.browserAction;
    if (actionApi && actionApi.onClicked) {
        actionApi.onClicked.addListener((tab) => {
            if (tab && tab.id) {
                if (typeof browser !== "undefined" && browser.tabs && browser.tabs.sendMessage) {
                    const res = browser.tabs.sendMessage(tab.id, { type: "TOGGLE_WIDGET" });
                    if (res && typeof res.catch === "function") {
                        res.catch(() => {
                            // Игнорируем ошибку на страницах, где нет content script
                        });
                    }
                }
                else if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.sendMessage) {
                    chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_WIDGET" }, () => {
                        if (chrome.runtime && chrome.runtime.lastError) {
                            // Игнорируем ошибку на страницах, где нет content script
                        }
                    });
                }
            }
        });
    }
})();
