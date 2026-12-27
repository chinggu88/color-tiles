// 서버와 브라우저가 같이 쓰는 규칙. 0은 빈 칸, 1~10은 타일 색.
export const COLS = 23, ROWS = 15, COLORS = 10, TILES = 200;
export const MIN_PLAYERS = 2, MAX_PLAYERS = 6;
export const DURATION = 120_000, COUNTDOWN = 3_000;
export const MISS_TIME = 10_000; // 각자 보드: 남은 시간에서 차감
export const MISS_STUN = 3_000;  // 한 보드: 잠깐 멈춤

export function makeBoard(random = Math.random) {
  let board;
  do {
    board = Array.from({ length: COLS * ROWS }, (_, i) => (i < TILES ? (i % COLORS) + 1 : 0));
    for (let i = board.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [board[i], board[j]] = [board[j], board[i]];
    }
  } while (!hasMove(board));
  return board;
}

// 빈 칸 i에서 상하좌우로 처음 만나는 타일 중 색이 겹치는 것들의 위치
export function matchAt(board, i) {
  if (board[i] !== 0) return [];
  const x0 = i % COLS, y0 = Math.floor(i / COLS), seen = [];
  for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
    for (let x = x0 + dx, y = y0 + dy; x >= 0 && x < COLS && y >= 0 && y < ROWS; x += dx, y += dy) {
      const c = y * COLS + x;
      if (board[c]) { seen.push(c); break; }
    }
  }
  return seen.filter(a => seen.some(b => b !== a && board[b] === board[a]));
}

export function hasMove(board) {
  return board.some((v, i) => v === 0 && matchAt(board, i).length > 0);
}

// 컴퓨터 상대: 평균 클릭 간격과 빗나갈 확률
export const BOTS = {
  easy: { label: '쉬움', gap: 4000, miss: .08 },
  normal: { label: '보통', gap: 2500, miss: .05 },
  hard: { label: '어려움', gap: 1300, miss: .02 },
};
