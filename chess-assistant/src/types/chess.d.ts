/**
 * Chess Assistant v2.9 — общие TypeScript-типы для background и content скриптов
 */

type ChessSquare = string;
type ChessColor = "w" | "b";
type LanguageCode = "ru" | "en";
type PlatformId = "chesscom" | "lichess";
type ArrowMode = "multi1" | "multi3" | "multi5";
type MarkerShape = "square" | "circle" | "none";
type SpeedMode = "bullet" | "blitz" | "rapid" | "ultra";
type AmateurMode = "off" | "legit1" | "legit2";
type LegitDelay = "50" | "250" | "500" | "1000" | "2000" | "3000" | "5000";

interface EvaluationScore {
  type: "cp" | "mate";
  value: number;
}

interface MoveCandidate {
  move: string;
  score: EvaluationScore | null;
  ponder: string | null;
  weight?: number;
}

interface BookMoveCandidate {
  move: string;
  weight: number;
  score: null;
  ponder: null;
}

interface AnalysisResponse {
  cancelled: boolean;
  timedOut?: boolean;
  failed?: boolean;
  fromBook?: boolean;
  fromTablebase?: boolean;
  moves: MoveCandidate[];
  ponderMove: string | null;
  bestMove: string | null;
  bestScore: EvaluationScore | null;
}

interface VisualsState {
  moves: MoveCandidate[];
  premoveMove?: string | null;
  activeTurn?: ChessColor;
  oppMove?: string | null;
}

interface AnalyzePositionMessage {
  type: "ANALYZE_POSITION";
  fen: string;
  uciBaseFen?: string | null;
  uciMoves?: string[] | null;
  depth?: number | null;
  movetime?: number | null;
  noTimeout?: boolean;
  multiPV?: number;
  preferCaroKann?: boolean;
  skipBook?: boolean;
  skipTablebase?: boolean;
  tablebaseTimeoutMs?: number;
}

interface SetMultiPVMessage {
  type: "SET_MULTIPV";
  multiPV: number;
}

interface StopAnalysisMessage {
  type: "STOP_ANALYSIS";
}

interface ToggleWidgetMessage {
  type: "TOGGLE_WIDGET";
}

type ExtensionMessage =
  | AnalyzePositionMessage
  | SetMultiPVMessage
  | StopAnalysisMessage
  | ToggleWidgetMessage;

interface OpeningBookApi {
  init(): Promise<boolean>;
  setBuffer(arrayBuffer: ArrayBuffer | null): void;
  isLoaded(): boolean;
  computeHash(fen: string): bigint | null;
  lookup(fen: string, maxMoves?: number): BookMoveCandidate[];
  lookupCaroKann(fen: string, maxMoves?: number): BookMoveCandidate[];
}

interface ExtActionApi {
  onClicked?: {
    addListener(callback: (tab: { id?: number }) => void): void;
  };
}

interface ExtRuntimeApi {
  lastError?: { message?: string };
  getURL(path: string): string;
  sendMessage(message: unknown, callback?: (response: unknown) => void): Promise<unknown> | void;
  onMessage: {
    addListener(
      callback: (
        request: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void
      ) => boolean | void
    ): void;
  };
}

interface ExtTabsApi {
  sendMessage(tabId: number, message: unknown, callback?: () => void): Promise<unknown> | void;
}

interface WebExtensionApi {
  runtime: ExtRuntimeApi;
  tabs?: ExtTabsApi;
  action?: ExtActionApi;
  browserAction?: ExtActionApi;
}

declare const browser: WebExtensionApi | undefined;
declare const chrome: WebExtensionApi | undefined;

interface Window {
  OpeningBook?: OpeningBookApi;
}

declare var module: { exports?: unknown } | undefined;
