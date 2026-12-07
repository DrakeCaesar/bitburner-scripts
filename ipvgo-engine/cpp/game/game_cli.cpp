// Command-line harness for the faithful IPvGO engine.
//
//   ipvgo_game selftest
//       Run built-in rule invariants; exits non-zero on failure.
//   ipvgo_game parity <cases.json>
//       Compare validMoves + score against captured game data.
//   ipvgo_game aimove <in.json> [out.json]
//       Emit the faithful faction AI move for the given position.
//   ipvgo_game gen <opponent> <size> <seedMs> <mathSeed>
//       Print a freshly generated board (obstacles + handicap).
//   ipvgo_game exploitplay <opponent> <size> <games> <depth> <seed> [fixed]
//       Black = policy-expectimax exploiter vs the scripted faction.
//   ipvgo_game profileworkload [games] [seed]
//   ipvgo_game prof [faction] [boardSize] [games] [nodeLimit]   (x64-Profile
//   build only)
//       Repeatable, approximately one-minute Release workload for CPU
//       profiling.
//   ipvgo_game exploitmove <in.json> [out.json]
//       Exploiter move for a game request (engine "exploit").
//   ipvgo_game serve
//       Long-lived engine: one JSON request per stdin line, one JSON response
//       per stdout line, with the search session kept alive across requests.
//   ipvgo_game policycheck <opponent> <size> [samples] [seed]
//       Compare the modeled reply distribution against sampled getMove().
//   ipvgo_game optbench [--seconds=S] [--positions=N] [--depth=D] [--reps=R]
//                       [--seed=S] [--factions=a,b] [--size=N]
//       Time fixed-depth searches on one reproducible position set (the node
//       count and value are printed so runs can be compared across builds).
//       Without --positions the sweep is sized to run for about --seconds
//       seconds.
//   ipvgo_game bench [budgetMs] [gamesPerFaction] [seed] [size]
//       Exploiter vs every faction with a live terminal view (board, win
//       table).

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <mutex>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <tuple>
#include <unordered_map>
#include <vector>

#include <nlohmann/json.hpp>

#include "analysis.hpp"
#include "bench_tui.hpp"
#include "cheats.hpp"
#include "exploiter.hpp"
#include "features.hpp"
#include "game_engine.hpp"
#include "go_game.hpp"
#include "influence.hpp"
#include "mcgs.hpp"
#include "opponents.hpp"
#include "optbench.hpp"
#include "patterns.hpp"
#include "playout/playout_search.hpp"
#include "profiler.hpp"
#include "rng.hpp"
#include "safety.hpp"
#include "setup.hpp"

using namespace ipvgo::game;
using ipvgo::search::BenchOptions;
using ipvgo::search::ExploitConfig;
using ipvgo::search::ExploitResult;
using ipvgo::search::McgsConfig;
using ipvgo::search::McgsResult;
using ipvgo::search::OptBenchOptions;
using ipvgo::search::reportedValue;
using ipvgo::search::runExploitBench;
using ipvgo::search::runExploitBenchJson;
using ipvgo::search::runExploiter;
using ipvgo::search::runMcgs;
using ipvgo::search::runOptBench;
using json = nlohmann::json;

namespace {

SimpleBoard parseBoard(const json &j) {
  SimpleBoard board(static_cast<int>(j.size()));
  int x = 0;
  for (const auto &col : j) {
    board[x] = col.get<std::string>();
    ++x;
  }
  return board;
}

GameState stateFromRequest(const json &req) {
  GameState state;
  state.board = parseBoard(req.at("board"));
  state.size = static_cast<int>(state.board.size());

  const std::string playAs = req.value("playAs", "X");
  const Color mover = parseColor(playAs);
  state.previousPlayer = oppositeColor(mover); // it is `mover`'s turn
  state.gameOver = false;
  state.passCount = req.value("passCount", 0);
  // Cheat bookkeeping travels with the request: the success chance falls with
  // every attempt made this game, and after the first failure the ejection risk
  // appears.
  state.cheatCount = req.value("cheatCount", 0);

  if (req.contains("opponent")) {
    if (auto ai = parseOpponent(req.at("opponent").get<std::string>()))
      state.ai = *ai;
  }
  if (req.contains("komi") && !req.at("komi").is_null()) {
    state.komiOverride = req.at("komi").get<double>();
    state.hasKomiOverride = true;
  }
  if (req.contains("history")) {
    for (const auto &snap : req.at("history")) {
      state.previousBoards.append(parseBoard(snap));
    }
  }
  if (req.contains("opponent")) {
    if (auto ai = parseOpponent(req.at("opponent").get<std::string>()))
      state.ai = *ai;
  }
  return state;
}

void printBoard(const SimpleBoard &b) {
  const int n = b.size();
  for (int x = 0; x < n; ++x)
    std::cout << std::string(b[x].data(), static_cast<size_t>(n)) << "\n";
}

// ---- selftest --------------------------------------------------------------

int g_failures = 0;
void check(bool cond, const std::string &label) {
  if (!cond) {
    ++g_failures;
    std::cerr << "FAIL: " << label << "\n";
  } else {
    std::cout << "ok: " << label << "\n";
  }
}

GameState stateFromSimple(const SimpleBoard &board, Color previousPlayer) {
  GameState s;
  s.board = board;
  s.size = static_cast<int>(board.size());
  s.previousPlayer = previousPlayer;
  return s;
}

int runSelftest() {
  // Capture: black plays the last liberty of a surrounded white stone at (2,2).
  {
    SimpleBoard b(5, std::string(5, '.'));
    b[2][2] = 'O'; // white stone
    b[2][1] = 'X'; // south
    b[2][3] = 'X'; // north
    b[1][2] = 'X'; // west
    // east neighbor (3,2) is the last liberty; black plays there.
    GameState s = stateFromSimple(b, Color::White); // black to move
    const bool ok = makeMove(s, 3, 2, Color::Black);
    check(ok, "capture: move accepted");
    check(s.board[2][2] == '.', "capture: white stone removed");
  }

  // Suicide: filling the last liberty of your own stone with no capture is
  // illegal.
  {
    SimpleBoard b(5, std::string(5, '.'));
    b[2][1] = 'O';
    b[2][3] = 'O';
    b[1][2] = 'O';
    b[3][2] = 'O'; // empty point (2,2) fully surrounded by white
    GameState s = stateFromSimple(b, Color::White); // black to move
    const Validity v = evaluateIfMoveIsValid(s, 2, 2, Color::Black);
    check(v == Validity::NoSuicide, "suicide: rejected as NoSuicide");
  }

  // Offline node cannot be played.
  {
    SimpleBoard b(5, std::string(5, '.'));
    b[0][0] = '#';
    GameState s = stateFromSimple(b, Color::White);
    check(evaluateIfMoveIsValid(s, 0, 0, Color::Black) == Validity::PointBroken,
          "offline: PointBroken");
  }

  // Superko: a move recreating any prior board position is illegal.
  {
    SimpleBoard empty(5, std::string(5, '.'));
    GameState s = stateFromSimple(empty, Color::White); // black to move
    const SimpleBoard afterCorner =
        evaluateMoveResult(empty, 0, 0, Color::Black);
    s.previousBoards.append(afterCorner);
    check(evaluateIfMoveIsValid(s, 0, 0, Color::Black) ==
              Validity::BoardRepeated,
          "superko: repeated board rejected");
    // A different, non-repeating move is still valid.
    check(evaluateIfMoveIsValid(s, 2, 2, Color::Black) == Validity::Valid,
          "superko: novel move allowed");
  }

  // Scoring: stones + enclosed empty territory + komi to white.
  {
    SimpleBoard b = {"XXXXX", "X...X", "X.X.X", "X...X", "XXXXX"};
    // Black wall enclosing empties; but center has a black stone. All empties
    // are black territory (single-color enclosure), plus all black stones.
    GameState s = stateFromSimple(b, Color::White);
    s.hasKomiOverride = true;
    s.komiOverride = 5.5;
    const Score sc = getScore(s);
    int blackStones = 0;
    for (int x = 0; x < b.size(); ++x)
      for (int y = 0; y < b.size(); ++y)
        if (b[x][y] == 'X')
          blackStones++;
    check(sc.blackPieces == blackStones, "scoring: black piece count");
    check(sc.blackTerritory == 8, "scoring: black territory = 8 empties");
    check(sc.komi == 5.5 && sc.whiteSum == 5.5,
          "scoring: komi applied to white only");
    check(blackWins(sc), "scoring: black wins");
  }

  // Obstacle generation is deterministic for a fixed seed and leaves no offline
  // board.
  {
    MathRandom mr(1);
    GameState a = newBoardState(9, Opponent::Netburners, true, 123456.0, mr);
    MathRandom mr2(1);
    GameState b = newBoardState(9, Opponent::Netburners, true, 123456.0, mr2);
    check(a.board == b.board, "obstacles: deterministic for fixed seed");
    int live = 0;
    for (int x = 0; x < a.board.size(); ++x)
      for (int y = 0; y < a.board.size(); ++y)
        if (a.board[x][y] != '#')
          live++;
    check(live > 0, "obstacles: some live nodes remain");
    // removeIslands guarantees no empty region of size <= 2 exists in
    // isolation.
    check(a.board.size() == 9 && a.board[0].size() == 9,
          "obstacles: size preserved");
  }

  // Handicap: Illuminati gets white starting stones; Netburners gets none.
  {
    MathRandom mr(7);
    GameState ill = newBoardState(9, Opponent::Illuminati, false, 0.0, mr);
    int white = 0;
    for (int x = 0; x < ill.board.size(); ++x)
      for (int y = 0; y < ill.board.size(); ++y)
        if (ill.board[x][y] == 'O')
          white++;
    check(white >= 1, "handicap: Illuminati has white stones");

    MathRandom mr2(7);
    GameState net = newBoardState(9, Opponent::Netburners, false, 0.0, mr2);
    int white2 = 0;
    for (int x = 0; x < net.board.size(); ++x)
      for (int y = 0; y < net.board.size(); ++y)
        if (net.board[x][y] == 'O')
          white2++;
    check(white2 == 0, "handicap: Netburners has none");
  }

  // World Daemon uses the fixed 19x19 bitverse board with handicap.
  {
    MathRandom mr(3);
    GameState wd = newBoardState(19, Opponent::WorldDaemon, true, 999.0, mr);
    check(wd.size == 19, "wd: board is 19x19");
    int offline = 0;
    for (int x = 0; x < wd.board.size(); ++x)
      for (int y = 0; y < wd.board.size(); ++y)
        if (wd.board[x][y] == '#')
          offline++;
    check(offline > 0, "wd: has fixed offline nodes");
  }

  // The bitwise capture sweep must agree with the reference flood fill on
  // arbitrary positions, including dead chains that predate the move (obstacle
  // and handicap generation can leave those).
  {
    std::mt19937_64 rng(20260101);
    const char alphabet[] = {'.', '.', '.', '.', 'X', 'X', 'O', 'O', '#'};
    long mismatches = 0;
    long checked = 0;
    for (int trial = 0; trial < 200; ++trial) {
      const int n = 5 + 2 * static_cast<int>(rng() % 3); // 5, 7, 9
      SimpleBoard board(n);
      for (int x = 0; x < n; ++x)
        for (int y = 0; y < n; ++y)
          board[x][y] = alphabet[rng() % sizeof(alphabet)];
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          if (board[x][y] != '.')
            continue;
          for (Color player : {Color::Black, Color::White}) {
            SimpleBoard reference = board;
            reference[x][y] = colorChar(player);
            updateCapturesFloodFill(reference, player);
            ++checked;
            if (reference != evaluateMoveResult(board, x, y, player))
              ++mismatches;
          }
        }
      }
    }
    check(mismatches == 0, "capture: bitwise sweep matches the flood fill (" +
                               std::to_string(checked) + " cases)");
  }

  // Make/unmake must restore a GameState exactly, or the search that mutates
  // one state in place would silently drift.
  {
    std::mt19937_64 rng(424242);
    const char alphabet[] = {'.', '.', '.', '.', 'X', 'X', 'O', 'O', '#'};
    long mismatches = 0;
    long checked = 0;
    for (int trial = 0; trial < 120; ++trial) {
      const int n = 5 + 2 * static_cast<int>(rng() % 3);
      SimpleBoard board(n);
      for (int x = 0; x < n; ++x)
        for (int y = 0; y < n; ++y)
          board[x][y] = alphabet[rng() % sizeof(alphabet)];
      GameState state = stateFromSimple(board, Color::White);
      const GameState before = state;
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          MoveUndo undo;
          if (!applyMove(state, x, y, Color::Black, undo))
            continue;
          ++checked;
          undoMove(state, undo);
          if (state.board != before.board ||
              state.previousPlayer != before.previousPlayer ||
              state.passCount != before.passCount ||
              state.gameOver != before.gameOver ||
              state.previousBoards.size() != before.previousBoards.size()) {
            ++mismatches;
          }
        }
      }
      MoveUndo undo;
      applyPass(state, Color::Black, undo);
      undoMove(state, undo);
      ++checked;
      if (state.previousPlayer != before.previousPlayer ||
          state.passCount != before.passCount)
        ++mismatches;
    }
    check(mismatches == 0, "make/unmake restores the state (" +
                               std::to_string(checked) + " cases)");
  }

  // Every faction returns a legal move (or pass) from a mid-game position.
  {
    SimpleBoard b = {".....", ".XO..", ".XO..", ".XO..", "....."};
    GameState s = stateFromSimple(b, Color::Black); // white (AI) to move
    for (Opponent ai :
         {Opponent::Netburners, Opponent::SlumSnakes, Opponent::TheBlackHand,
          Opponent::Tetrads, Opponent::Daedalus, Opponent::Illuminati}) {
      s.ai = ai;
      MathRandom mr(42);
      const Play p = getMove(s, Color::White, ai, 55555.0, mr);
      bool legal =
          p.type == PlayType::Pass ||
          (p.type == PlayType::Move &&
           evaluateIfMoveIsValid(s, p.x, p.y, Color::White) == Validity::Valid);
      check(legal, "ai move legal for " + opponentName(ai));
    }
  }

  // ---- Static safety analysis (Benson / vital) ---------------------------
  {
    auto countSafe = [&](const SimpleBoard &b, Color c, bool vital) {
      const ChainSet cs = computeChains(b);
      const SafetyResult r = analyzeSafety(b, cs, c, vital);
      int chains = 0;
      for (int i = 0; i < cs.count; ++i) {
        if (cs.chainColor[i] == colorChar(c) && r.safe(i))
          ++chains;
      }
      return chains;
    };

    // Two separate one-point eyes: pass-alive. Columns are columns, so the
    // board below is a 5x3 wall with holes at (1,1) and (3,1).
    const SimpleBoard twoEyes = {
        "XXX.....", "X.X.....", "XXX.....", "X.X.....",
        "XXX.....", "........", "........", "........",
    };
    check(countSafe(twoEyes, Color::Black, false) == 1,
          "benson: a group with two real eyes is pass-alive");

    // The same wall with one hole: White can throw in at the second point, so
    // it is not pass-alive. This is the case the evaluator used to over-credit.
    const SimpleBoard oneEye = {
        "XXX.....", "X.X.....", "XXX.....", "........",
        "........", "........", "........", "........",
    };
    check(countSafe(oneEye, Color::Black, false) == 0,
          "benson: one eye is not pass-alive");

    // A 2x2 eye space is a single region, not two eyes - the opponent can play
    // inside and make a dead shape, so it must not count as alive.
    const SimpleBoard falseEye = {
        ".XX.....", "X..X....", "X..X....", ".XX.....",
        "........", "........", "........", "........",
    };
    check(countSafe(falseEye, Color::Black, false) == 0,
          "benson: a 2x2 eye space is not two eyes");

    // A scattered group with no eyes at all must not be pass-alive - this is
    // the exact situation that made the 7x7 Netburners loss look like a win.
    const SimpleBoard scattered = {
        "X.X.X...", ".O.O....", "X.X.X...", "........",
        "........", "........", "........", "........",
    };
    check(countSafe(scattered, Color::Black, false) == 0,
          "benson: scattered stones are not pass-alive");
    check(countSafe(scattered, Color::White, false) == 0,
          "benson: the opponent's scattered stones are not either");

    // Benson must never claim life for a dead-looking group even with the vital
    // extension: the extension only ever adds chains, never removes them.
    check(countSafe(twoEyes, Color::Black, true) >=
              countSafe(twoEyes, Color::Black, false),
          "vital: never weaker than benson");
  }

  // ---- Influence operator (Bouzy dilation) -------------------------------
  {
    // What this operator gives is reach: how far a colour's influence extends.
    // It does NOT measure strength - a scattered group and a connected one of
    // the same size reach about as far - which is why using it to price
    // connection did not work. The tests below pin down what it does promise.
    const SimpleBoard none = {
        "........", "........", "........", "........",
        "........", "........", "........", "........",
    };
    check(ipvgo::game::computeInfluence(none, 5).diff() == 0,
          "influence: an empty board is neutral");

    const SimpleBoard lone = {
        "........", "........", "........", "........",
        "....X...", "........", "........", "........",
    };
    const ipvgo::game::Influence li = ipvgo::game::computeInfluence(lone, 5);
    const int stone = flatIndex(8, 4, 4);
    const int adjacent = flatIndex(8, 4, 5);
    const int far = flatIndex(8, 0, 0);
    check(li.value[static_cast<size_t>(stone)] > 0,
          "influence: a stone seeds its own point");
    check(li.value[static_cast<size_t>(adjacent)] >
              li.value[static_cast<size_t>(far)],
          "influence: influence is stronger next to a stone than far from it");
    check(li.diff() > 0, "influence: a lone black stone is positive");

    // The opponent's field must have the opposite sign.
    const SimpleBoard both = {
        "........", "........", "........", "........",
        "....X...", "........", "........", "........",
    };
    SimpleBoard mixed = both;
    mixed[1][1] = 'O';
    const ipvgo::game::Influence mi = ipvgo::game::computeInfluence(mixed, 5);
    check(mi.value[static_cast<size_t>(flatIndex(8, 1, 1))] < 0,
          "influence: a white stone is negative");
  }

  // ---- Pattern matcher: the bitset version must equal the slow oracle
  // --------
  {
    std::mt19937_64 rng(20260101ULL);
    long checkedCells = 0;
    long mismatches = 0;
    long matched = 0;
    for (int board = 0; board < 240; ++board) {
      const int n = 5 + static_cast<int>(rng() % 5) * 2; // 5,7,9,11,13
      SimpleBoard b(n);
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          const uint64_t r = rng() % 100;
          // Skew towards stones so patterns actually fire; keep some obstacles.
          b[x][y] = r < 38 ? 'X' : r < 72 ? 'O' : r < 76 ? '#' : '.';
        }
      }
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          for (Color c : {Color::Black, Color::White}) {
            const bool fast = matchesAnyPattern(b, x, y, c);
            const bool slow = matchesAnyPatternSlow(b, x, y, c);
            if (fast != slow)
              ++mismatches;
            if (fast)
              ++matched;
            ++checkedCells;
          }
        }
      }
    }
    check(mismatches == 0, "pattern matching: bitset agrees with the oracle (" +
                               std::to_string(checkedCells) + " cells, " +
                               std::to_string(matched) + " matches)");

    // A pattern that must fire: a hane shape in the corner.
    const SimpleBoard hane = {
        "OX......", "........", "........", "........",
        "........", "........", "........", "........",
    };
    check(matchesAnyPattern(hane, 1, 0, Color::White) ==
              matchesAnyPatternSlow(hane, 1, 0, Color::White),
          "pattern matching: corner hane agrees");
  }

  // ---- Liberty queries: the bit-plane answers must equal the chain reference
  // ---
  {
    std::mt19937_64 rng(20260202ULL);
    long checkedPoints = 0;
    long mismatches = 0;
    long foundWeakest = 0;
    for (int board = 0; board < 160; ++board) {
      const int n = 5 + static_cast<int>(rng() % 8) * 2; // 5,7,9,11,13,17,19
      SimpleBoard b(n);
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          const uint64_t r = rng() % 100;
          b[x][y] = r < 40 ? 'X' : r < 74 ? 'O' : r < 78 ? '#' : '.';
        }
      }
      const ChainSet cs = computeChains(b);
      const BoardBits bits(b);
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          if (b[x][y] != '.')
            continue;
          for (const Color side : {Color::Black, Color::White}) {
            // effectiveLibertyCount against the chain implementation that
            // builds the whole merged chain.
            const int fast = bits.effectiveLibertyCount(x, y, side);
            const int reference = static_cast<int>(
                findEffectiveLibertiesOfNewMove(b, x, y, side).size());
            if (fast != reference) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: effectiveLibertyCount mismatch at " << n
                          << "x" << n << " (" << x << "," << y << ") "
                          << (side == Color::Black ? "black" : "white")
                          << ": fast " << fast << ", reference " << reference
                          << "\n"
                          << boardString(b) << "\n";
              }
            }
            const int minFast = bits.minAdjacentLibertyCount(x, y, side);
            const int minReference =
                findMinLibertyCountOfAdjacentChains(b, x, y, side);
            if (minFast != minReference) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: minAdjacentLibertyCount mismatch at "
                          << n << "x" << n << " (" << x << "," << y << ") "
                          << (side == Color::Black ? "black" : "white")
                          << ": fast " << minFast << ", reference "
                          << minReference << "\n"
                          << boardString(b) << "\n";
              }
            }
            // The chain queries the move generators use now: same answers, read
            // out of the chain set instead of a word flood.
            const int chainFast = chainEffectiveLiberties(cs, x, y, side);
            if (chainFast != reference) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: chainEffectiveLiberties mismatch at "
                          << n << "x" << n << " (" << x << "," << y << ") "
                          << (side == Color::Black ? "black" : "white")
                          << ": chain " << chainFast << ", reference "
                          << reference << "\n"
                          << boardString(b) << "\n";
              }
            }
            const int chainMin = chainMinAdjacentLiberties(cs, x, y, side);
            if (chainMin != minReference) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: chainMinAdjacentLiberties mismatch at "
                          << n << "x" << n << " (" << x << "," << y << ") "
                          << (side == Color::Black ? "black" : "white")
                          << ": chain " << chainMin << ", reference "
                          << minReference << "\n"
                          << boardString(b) << "\n";
              }
            }
            const BoardBits::Weakest weakest =
                bits.weakestAdjacent(cs, x, y, side);
            const WeakestChain referenceWeakest =
                findEnemyNeighborChainWithFewestLiberties(b, x, y, side);
            const int referenceLength =
                referenceWeakest.found ? referenceWeakest.length : 0;
            const int referenceLiberties =
                referenceWeakest.found
                    ? static_cast<int>(referenceWeakest.liberties.size())
                    : 0;
            if (weakest.found != referenceWeakest.found ||
                weakest.stones != referenceLength ||
                weakest.liberties != referenceLiberties) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: weakestAdjacent mismatch at " << n
                          << "x" << n << " (" << x << "," << y << "): fast "
                          << weakest.found << "/" << weakest.stones << "/"
                          << weakest.liberties << ", reference "
                          << referenceWeakest.found << "/" << referenceLength
                          << "/" << referenceLiberties << "\n"
                          << boardString(b) << "\n";
              }
            }
            const WeakestAdjacent chainWeakest =
                chainWeakestAdjacent(cs, x, y, side);
            if (chainWeakest.found != weakest.found ||
                chainWeakest.stones != weakest.stones ||
                chainWeakest.liberties != weakest.liberties ||
                chainWeakest.libertyGroups != weakest.libertyGroups) {
              ++mismatches;
              if (mismatches <= 5) {
                std::cerr << "selftest: chainWeakestAdjacent mismatch at " << n
                          << "x" << n << " (" << x << "," << y << "): chain "
                          << chainWeakest.found << "/" << chainWeakest.stones
                          << "/" << chainWeakest.liberties << "/"
                          << chainWeakest.libertyGroups << ", bit planes "
                          << weakest.found << "/" << weakest.stones << "/"
                          << weakest.liberties << "/" << weakest.libertyGroups
                          << "\n"
                          << boardString(b) << "\n";
              }
            }
            if (weakest.found)
              ++foundWeakest;
            ++checkedPoints;
          }
        }
      }
    }
    check(mismatches == 0, "liberty queries: chain and bit-plane answers agree "
                           "with the reference (" +
                               std::to_string(checkedPoints) + " queries, " +
                               std::to_string(foundWeakest) +
                               " with an adjacent chain)");
  }

  // ---- Region border flags: the chain pass records what the leaf eval reads
  // ----
  {
    std::mt19937_64 rng(20260404ULL);
    long regions = 0;
    long mismatches = 0;
    for (int board = 0; board < 120; ++board) {
      const int n = 5 + static_cast<int>(rng() % 8) * 2; // 5,7,9,11,13,17,19
      SimpleBoard b(n);
      for (int x = 0; x < n; ++x) {
        for (int y = 0; y < n; ++y) {
          const uint64_t r = rng() % 100;
          b[x][y] = r < 40 ? 'X' : r < 74 ? 'O' : r < 78 ? '#' : '.';
        }
      }
      const ChainSet cs = computeChains(b);
      for (int c = 0; c < cs.count; ++c) {
        if (cs.chainColor[c] != '.')
          continue;
        ++regions;
        uint8_t expected = 0;
        for (const int idx : cs.members(c)) {
          for (const int nIdx : onBoardNeighbors(n, idx / n, idx % n)) {
            const char nc = b[nIdx / n][nIdx % n];
            if (nc == 'X')
              expected |= 1;
            else if (nc == 'O')
              expected |= 2;
          }
        }
        if (cs.border[static_cast<size_t>(c)] != expected) {
          ++mismatches;
          if (mismatches <= 5) {
            std::cerr << "selftest: region border mismatch at " << n << "x" << n
                      << " chain " << c << ": recorded "
                      << static_cast<int>(cs.border[static_cast<size_t>(c)])
                      << ", expected " << static_cast<int>(expected) << "\n"
                      << boardString(b) << "\n";
          }
        }
      }
    }
    check(mismatches == 0, "region border flags agree with a member scan (" +
                               std::to_string(regions) + " regions)");
  }

  // ---- Chain arrays: the worst case must fit their capacity
  // ---------------------
  {
    // A checkerboard is the worst case for the liberty arrays: every stone is
    // its own chain, so each empty point contributes four (chain, liberty)
    // pairs. At 19x19 that is 368 pairs - the arrays were sized kMaxPoints
    // (361) and this overflowed.
    constexpr int kSize = 19;
    SimpleBoard b(kSize);
    for (int x = 0; x < kSize; ++x)
      for (int y = 0; y < kSize; ++y)
        b[x][y] = ((x + y) % 2 == 0) ? 'X' : '.';
    const ChainSet cs = computeChains(b);
    long pairs = 0;
    bool consistent = true;
    for (int c = 0; c < cs.count; ++c) {
      const int liberties = cs.libertyCount(c);
      if (liberties < 0)
        consistent = false;
      pairs += liberties;
      for (const int lib : cs.liberties(c))
        if (lib < 0 || lib >= kSize * kSize ||
            b[lib / kSize][lib % kSize] != '.')
          consistent = false;
    }
    check(consistent && pairs > ChainSet::kMaxPoints &&
              pairs <= ChainSet::kMaxLiberties,
          "chain arrays: worst case 19x19 fits (" + std::to_string(pairs) +
              " liberty pairs, capacity " +
              std::to_string(ChainSet::kMaxLiberties) + ")");
  }

  std::cout << (g_failures ? "\nSELFTEST FAILED\n" : "\nSELFTEST PASSED\n");
  return g_failures ? 1 : 0;
}

// ---- parity ----------------------------------------------------------------

int runParity(const std::string &path) {
  std::ifstream in(path);
  if (!in) {
    std::cerr << "cannot open " << path << "\n";
    return 1;
  }
  json cases;
  in >> cases;

  int mismatches = 0;
  int total = 0;
  for (const auto &tc : cases) {
    ++total;
    GameState state = stateFromRequest(tc);
    const Color mover = oppositeColor(state.previousPlayer);

    if (tc.contains("validMoves")) {
      const json &vm = tc.at("validMoves");
      const int N = state.size;
      bool ok = true;
      for (int x = 0; x < N && ok; ++x) {
        for (int y = 0; y < N && ok; ++y) {
          const bool expected = vm[x][y].get<bool>();
          const bool actual =
              evaluateIfMoveIsValid(state, x, y, mover) == Validity::Valid;
          if (expected != actual) {
            ok = false;
            std::cerr << "case " << (total - 1) << " validMove mismatch at "
                      << x << "," << y << " expected " << expected << " got "
                      << actual << "\n";
          }
        }
      }
      if (!ok)
        ++mismatches;
    }

    if (tc.contains("score")) {
      const Score sc = getScore(state);
      const double eb = tc.at("score").at("black").get<double>();
      const double ew = tc.at("score").at("white").get<double>();
      if (eb != sc.blackSum || ew != sc.whiteSum) {
        ++mismatches;
        std::cerr << "case " << (total - 1)
                  << " score mismatch: expected B=" << eb << " W=" << ew
                  << " got B=" << sc.blackSum << " W=" << sc.whiteSum << "\n";
      }
    }
  }

  std::cout << "parity: " << (total - mismatches) << "/" << total
            << " cases matched\n";
  return mismatches ? 1 : 0;
}

// ---- aimove ----------------------------------------------------------------

int runAiMove(const std::string &inPath, const std::string &outPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;

  GameState state = stateFromRequest(req);
  const Color mover = oppositeColor(state.previousPlayer);
  const double seedMs = req.value("seedMs", 0.0);
  const uint64_t mathSeed = req.value("mathSeed", static_cast<uint64_t>(0));
  MathRandom mr(mathSeed);

  const Play play = getMove(state, mover, state.ai, seedMs, mr);
  json out;
  if (play.type == PlayType::Move)
    out["move"] = {{"type", "move"}, {"x", play.x}, {"y", play.y}};
  else
    out["move"] = {{"type", "pass"}};

  const std::string text = out.dump();
  if (!outPath.empty()) {
    std::ofstream(outPath) << text;
  } else {
    std::cout << text << "\n";
  }
  return 0;
}

// ---- mcgsmove (faithful rules + graph search, Black only) ------------------

bool actionAllowed(const json &req, int N, int action) {
  if (!req.contains("validMoves") || req.at("validMoves").is_null())
    return true;
  const json &vm = req.at("validMoves");
  if (action == ipvgo::search::passAction(N))
    return true;
  const int x = action / N;
  const int y = action % N;
  if (x < 0 || y < 0 || x >= N || y >= N)
    return false;
  return vm[x][y].get<bool>();
}

json actionToMoveJson(int N, int action) {
  if (action == ipvgo::search::passAction(N))
    return json{{"type", "pass"}};
  return json{{"type", "move"}, {"x", action / N}, {"y", action % N}};
}

int pickMcgsAction(const McgsResult &result, int N, const json &req) {
  if (actionAllowed(req, N, result.bestAction))
    return result.bestAction;

  std::vector<std::pair<float, int>> ranked;
  ranked.reserve(result.visitPolicy.size());
  for (size_t i = 0; i < result.visitPolicy.size(); ++i) {
    const int action = static_cast<int>(i);
    if (!actionAllowed(req, N, action))
      continue;
    ranked.emplace_back(result.visitPolicy[i], action);
  }
  if (ranked.empty())
    return ipvgo::search::passAction(N);
  std::sort(ranked.begin(), ranked.end(),
            [](const auto &a, const auto &b) { return a.first > b.first; });
  return ranked[0].second;
}

int runMcgsMove(const std::string &inPath, const std::string &outPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;

  GameState state = stateFromRequest(req);
  const Color mover = whoseTurn(state);
  if (mover != Color::Black) {
    std::cerr << "mcgsmove: playAs must be Black (X); it is not Black's turn\n";
    return 1;
  }

  McgsConfig cfg;
  cfg.playouts = req.value("iterations", 10000);
  cfg.threads = req.value("threads", 0);
  cfg.exploration = req.value("exploration", 0.3);
  cfg.useAiTweaks = req.value("useAiTweaks", true);
  cfg.suppressTransposition = req.value("suppressTransposition", true);
  const uint64_t seed = req.value("seed", static_cast<uint64_t>(0));
  const uint64_t mathSeed = req.value("mathSeed", static_cast<uint64_t>(0));

  const auto t0 = std::chrono::steady_clock::now();
  const McgsResult result = runMcgs(state, cfg, seed, mathSeed);
  const auto ms = std::chrono::duration<double, std::milli>(
                      std::chrono::steady_clock::now() - t0)
                      .count();

  const int action = pickMcgsAction(result, state.size, req);
  json out;
  out["move"] = actionToMoveJson(state.size, action);
  out["iterations"] = cfg.playouts;
  out["elapsedMs"] = ms;
  out["rootValue"] = result.rootValue;
  out["engine"] = "mcgs";

  const std::string text = out.dump();
  if (!outPath.empty()) {
    std::ofstream fout(outPath);
    fout << text;
  } else {
    std::cout << text << "\n";
  }
  return 0;
}

// ---- mcgsplay (MCGS Black vs scripted faction White) -----------------------

int runMcgsPlay(const std::string &opponentName, int size, int games,
                int playouts, uint64_t seed) {
  const Opponent ai =
      parseOpponent(opponentName).value_or(Opponent::Netburners);
  std::mt19937_64 rng(seed ? seed : 1);

  McgsConfig cfg;
  cfg.playouts = playouts;
  cfg.useAiTweaks = false;

  int wins = 0;
  double totalBlackMs = 0.0;
  long totalMoves = 0;

  for (int g = 0; g < games; ++g) {
    const double clockMs = static_cast<double>(rng() % 30000000u);
    const uint64_t mathSeed = rng();
    MathRandom mathRng(mathSeed);
    GameState state = newBoardState(size, ai, true, clockMs, mathRng);
    int whiteMoves = 0;
    const int moveCap = size * size * 4;

    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      if (whoseTurn(state) != Color::Black) {
        std::cerr << "mcgsplay: expected Black to move\n";
        return 1;
      }

      const auto t0 = std::chrono::steady_clock::now();
      const McgsResult search = runMcgs(
          state, cfg, static_cast<uint64_t>(rng()), mathSeed, whiteMoves);
      totalBlackMs += std::chrono::duration<double, std::milli>(
                          std::chrono::steady_clock::now() - t0)
                          .count();

      const int action = search.bestAction;
      if (action == ipvgo::search::passAction(size)) {
        passTurn(state, Color::Black);
      } else {
        const int x = action / size;
        const int y = action % size;
        if (!makeMove(state, x, y, Color::Black))
          passTurn(state, Color::Black);
      }
      ++totalMoves;
      if (state.gameOver)
        break;

      const Play wp = getMove(state, Color::White, ai, 0.0, mathRng);
      ++whiteMoves;
      if (wp.type == PlayType::Pass) {
        passTurn(state, Color::White);
      } else if (!makeMove(state, wp.x, wp.y, Color::White)) {
        passTurn(state, Color::White);
      }
      if (state.gameOver)
        break;
    }

    const Score sc = getScore(state);
    if (blackWins(sc))
      ++wins;
  }

  const double avgMs =
      totalMoves > 0 ? totalBlackMs / static_cast<double>(totalMoves) : 0.0;
  const double winPct = 100.0 * wins / std::max(games, 1);
  std::cout << "mcgsplay: " << opponentName << " " << size << "x" << size << " "
            << "wins=" << wins << "/" << games << " (" << winPct << "%) "
            << "playouts=" << playouts << " avgBlackThinkMs=" << avgMs << "\n";
  return wins == games ? 0 : 1;
}

// ---- exploitmove (policy-expectimax search, Black only) --------------------

int pickExploitAction(const ExploitResult &result, int N, const json &req) {
  for (const auto &[action, value] : result.rootScores) {
    (void)value;
    if (actionAllowed(req, N, action))
      return action;
  }
  return ipvgo::search::passAction(N);
}

// Parity check for the live game: was White's actual reply one of the moves the
// search's model gives probability to? The caller sends the position White
// moved in (playAs "O") and the move, and nothing is searched - one policy
// build, no deepening.
json checkWhiteReplyJson(const json &req) {
  const GameState state = stateFromRequest(req);
  if (whoseTurn(state) != Color::White) {
    return json{
        {"error", "whiteReplyCheck needs a position where White is to move"}};
  }
  const json &played = req.at("whiteReplyCheck");
  const bool pass = played.value("pass", false);
  const int x = played.value("x", -1);
  const int y = played.value("y", -1);

  ExploitConfig cfg;
  cfg.whiteChildren = req.value("whiteChildren", 6);
  cfg.whiteMass = req.value("whiteMass", 0.9);
  cfg.verifyRootReplies = req.value("verifyRootReplies", false);
  const ipvgo::search::WhiteReplyReport report =
      ipvgo::search::checkWhiteReply(state, x, y, pass, cfg);

  return json{{"whiteReply", json{{"modelled", report.modelled},
                                  {"prob", report.prob},
                                  {"rank", report.rank},
                                  {"modelledCount", report.modelledCount},
                                  {"kept", report.kept},
                                  {"keptCount", report.keptCount},
                                  {"coveredMass", report.coveredMass},
                                  {"pass", pass},
                                  {"x", x},
                                  {"y", y}}}};
}

// Computes one Black move from a game request. Shared by `exploitmove` (one
// process per move) and `serve` (one process for a whole game or session, which
// is what lets the search reuse positions from earlier moves).
json computeExploitMoveJson(const json &req,
                            ipvgo::search::SearchSession *session,
                            const std::atomic<bool> *cancel = nullptr) {
  if (req.contains("whiteReplyCheck"))
    return checkWhiteReplyJson(req);
  // A new game restarts the move history, so a history that shrank since the
  // last request means the cached positions belong to a game that is over.
  // Speculative (cancellable) searches must not move that marker.
  if (session != nullptr && cancel == nullptr && req.contains("history") &&
      req.at("history").is_array()) {
    session->noteRequest(req.at("history").size());
  }
  GameState state = stateFromRequest(req);
  if (whoseTurn(state) != Color::Black) {
    return json{{"error", "playAs must be Black (X); it is not Black's turn"}};
  }

  ExploitConfig cfg;
  cfg.depth = req.value("depth", 4);
  cfg.maxDepth = req.value("maxDepth", 10); // 0 asks for the automatic ceiling
  cfg.autoDepth = req.value("autoDepth", false);
  cfg.perMoveBudget = req.value("perMoveBudget", false);
  cfg.widen = req.value("widen", false);
  cfg.beam = req.value("beam", 12);
  cfg.whiteChildren = req.value("whiteChildren", 6);
  cfg.whiteMass = req.value("whiteMass", 0.9);
  cfg.endgameEmpties = req.value("endgameEmpties", 8);
  cfg.nodeBudget = req.value("nodeBudget", 200000);
  cfg.threads = req.value("threads", 0);
  cfg.budgetMs = req.value("budgetMs", 0);
  // `iterations` is what the in-game client sends; treat it as a node budget.
  cfg.whiteWorstCase = req.value("whiteWorstCase", false);
  cfg.adaptiveWidth = req.value("adaptiveWidth", true);
  // Verify the played move against every reply in the model, not just the
  // likely ones.
  cfg.verifyRootReplies = req.value("verifyRootReplies", false);
  cfg.nodeLimit = req.value("nodeLimit", 0L);
  if (cfg.nodeLimit <= 0)
    cfg.nodeLimit = req.value("iterations", 0L);
  if (cfg.nodeLimit > 0)
    cfg.budgetMs = 0;
  cfg.cancel = cancel;
  cfg.carry = req.value("carry", false);
  // Play uses the faster dynamic root scheduler; IPVGO_DETERMINISTIC=1 pins the
  // round-robin split for a repeatable session.
  cfg.deterministic = std::getenv("IPVGO_DETERMINISTIC") != nullptr;
  // Cheat moves: enabled by the caller, which knows the game's cheat count and
  // stats.
  cfg.cheatsEnabled = req.value("cheats", false);
  cfg.crimeSuccessMult = req.value("crimeSuccessMult", 1.0);
  cfg.sourceFile14Level = req.value("sourceFile14Level", 0);
  cfg.maxCheatPairs = req.value("maxCheatPairs", 6);
  cfg.cheatMargin = req.value("cheatMargin", 0.1);
  cfg.cheatMaxAttempts = std::clamp(req.value("cheatMaxAttempts", 2), 0, 99);
  cfg.cheatOnlyWhenLosing = req.value("cheatLosingGate", true);
  if (req.contains("whiteSeeds") && req.at("whiteSeeds").is_array()) {
    for (const auto &seed : req.at("whiteSeeds")) {
      if (seed.is_number())
        cfg.whiteSeeds.push_back(seed.get<double>());
    }
  }
  cfg.whiteChoice = std::max(1, req.value("whiteChoice", 1));
  cfg.seedWaitCost = std::max(0.0, req.value("seedWaitCost", 0.0));
  cfg.replyDepthCost = std::max(0.0, req.value("replyDepthCost", 0.0));

  const auto t0 = std::chrono::steady_clock::now();
  const ExploitResult result = runExploiter(state, cfg, nullptr, session);
  if (result.cancelled)
    return json{{"cancelled", true}};
  const auto ms = std::chrono::duration<double, std::milli>(
                      std::chrono::steady_clock::now() - t0)
                      .count();

  const int action = pickExploitAction(result, state.size, req);
  json out;
  out["move"] = actionToMoveJson(state.size, action);
  out["depth"] = result.depth;
  out["value"] = reportedValue(result.value);
  out["nodes"] = result.nodes;
  out["elapsedMs"] = ms;
  // Root width and the reply pruning actually used, so a search can be read
  // without guessing: the root is not every legal point, and White's replies
  // are capped at every node including the children of the move we pick.
  out["rootMoves"] = static_cast<int>(result.rootScores.size());
  out["search"] = json{{"beam", cfg.beam},
                       {"whiteChildren", cfg.whiteChildren},
                       {"whiteMass", cfg.whiteMass},
                       {"whiteWorstCase", cfg.whiteWorstCase},
                       {"adaptiveWidth", cfg.adaptiveWidth},
                       {"verifyRootReplies", cfg.verifyRootReplies},
                       {"endgameEmpties", cfg.endgameEmpties}};
  out["memoHits"] = result.memoHits;
  out["reusedHits"] = result.memoReusedHits;
  // `nodes` is the kept iteration only; these say what the whole move cost.
  out["spentNodes"] = result.spentNodes;
  out["discarded"] = result.discardedIterations;
  out["endgameCuts"] = result.budgetCuts;
  out["cachedEntries"] = result.cachedEntries;
  out["sessionResets"] = result.sessionResets;
  if (cfg.cheatsEnabled) {
    out["cheat"] =
        json{{"kind", result.cheat.kind},
             {"x1", result.cheat.x1},
             {"y1", result.cheat.y1},
             {"x2", result.cheat.x2},
             {"y2", result.cheat.y2},
             {"value", reportedValue(result.cheat.value)},
             {"successChance", result.cheat.successChance},
             {"bestMoveValue", reportedValue(result.cheat.bestMoveValue)},
             {"currentValue", reportedValue(result.cheat.currentValue)},
             {"margin", cfg.cheatMargin},
             {"maxAttempts", cfg.cheatMaxAttempts},
             {"onlyWhenLosing", cfg.cheatOnlyWhenLosing},
             {"reason", result.cheat.reason}};
    out["cheatPreferred"] = result.cheatPreferred;
  }
  out["engine"] = "exploit";
  if (!result.seedPlan.empty()) {
    json plan = json::array();
    for (const auto &choice : result.seedPlan) {
      plan.push_back(json{
          {"seed", choice.seedMs},
          {"move", actionToMoveJson(state.size, choice.action)},
          {"value", reportedValue(choice.value)},
          {"reply", choice.replyAction < 0
                        ? json(nullptr)
                        : actionToMoveJson(state.size, choice.replyAction)},
          {"replyProb", choice.replyProb}});
    }
    out["seedPlan"] = plan;
  }
  return out;
}

int runExploitMove(const std::string &inPath, const std::string &outPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;

  const json out = computeExploitMoveJson(req, nullptr);
  if (out.contains("error")) {
    std::cerr << "exploitmove: " << out["error"].get<std::string>() << "\n";
    return 1;
  }

  const std::string text = out.dump();
  if (!outPath.empty()) {
    std::ofstream fout(outPath);
    fout << text;
  } else {
    std::cout << text << "\n";
  }
  return 0;
}

// ---- playout engine requests ------------------------------------------------

ipvgo::search::playout::PlayoutConfig
playoutConfigFromRequest(const json &req) {
  ipvgo::search::playout::PlayoutConfig cfg;
  // The in-game client sends `iterations`; for this engine it means playouts
  // per move, the same way the exploit engine reads it as a node budget. The
  // response reports how many playouts were actually run, so the two can never
  // be confused after the fact.
  cfg.playoutsPerMove = req.value("playouts", req.value("iterations", 10000L));
  cfg.exploration = req.value("exploration", 0.3);
  cfg.useAiTweaks = req.value("aiTweaks", true);
  cfg.suppressTransposition = req.value("suppressTransposition", true);
  cfg.maxNodes = static_cast<int>(req.value("nodeCap", 200000L));
  // Same convention as the exploiter: 0 means one worker per CPU core.
  cfg.threads = req.value("threads", 0);
  cfg.timeLimitMs = req.value("budgetMs", 0);
  return cfg;
}

json computePlayoutMoveJson(const json &req,
                            ipvgo::search::playout::PlayoutSession *session,
                            const std::atomic<bool> *cancel = nullptr) {
  // A new game restarts the move history, which is the session's signal to drop
  // the graph: positions from the previous game say nothing about this one.
  if (session != nullptr && cancel == nullptr && req.contains("history") &&
      req.at("history").is_array()) {
    session->noteRequest(req.at("history").size());
  }
  GameState state = stateFromRequest(req);
  if (whoseTurn(state) != Color::Black) {
    return json{{"error", "playAs must be Black (X); it is not Black's turn"}};
  }
  if (state.size != ipvgo::search::playout::kSize) {
    // The playout engine is a 5x5 player by construction - its board is a flat
    // 25-entry array and its opponent model is tuned for that board. A bigger
    // subnet belongs to the exploiter, which covers every size.
    return json{
        {"error", "the playout engine plays 5x5 boards only; this board is " +
                      std::to_string(state.size) + "x" +
                      std::to_string(state.size)}};
  }

  ipvgo::search::playout::PlayoutConfig cfg = playoutConfigFromRequest(req);
  cfg.komi = getKomi(state);
  cfg.cancel = cancel;

  const auto t0 = std::chrono::steady_clock::now();
  const ipvgo::search::playout::PlayoutResult result =
      ipvgo::search::playout::runPlayoutSearch(state, cfg, session);
  if (result.cancelled)
    return json{{"cancelled", true}};
  const auto ms = std::chrono::duration<double, std::milli>(
                      std::chrono::steady_clock::now() - t0)
                      .count();

  json out;
  out["move"] = actionToMoveJson(state.size, result.bestAction);
  // The graph search reports what it counted, not an estimate of it: how many
  // playouts reached this position's children and what share of the board the
  // playouts gave Black.
  out["value"] = result.value;
  out["playouts"] = result.playouts;
  out["nodes"] = result.nodes;
  out["elapsedMs"] = ms;
  out["rootMoves"] = static_cast<int>(result.rootScores.size());
  if (!result.note.empty())
    out["note"] = result.note;
  out["engine"] = "playout";
  return out;
}

// ---- refparity (differential test against the reference implementation) ----

// Reads the corpus that `tools/refparity.mjs` produced by running the reference
// script, and recomputes every deterministic part of it here. A pass means the
// two agree on liberty counts, the influence map, the terminal score in both
// modes, White's eye count, and the children and weights of every position in
// the corpus - which is everything the stochastic search is built from.
//
// The search itself is deliberately not compared move for move: both sides draw
// random numbers, and two independent random streams will not agree on a
// sampled move even when the engine behind them is identical.
int runRefParity(const std::string &corpusPath) {
  std::ifstream in(corpusPath);
  if (!in) {
    std::cerr << "refparity: cannot open " << corpusPath << "\n";
    return 1;
  }
  json corpus;
  in >> corpus;
  if (!corpus.contains("cases") || !corpus.at("cases").is_array()) {
    std::cerr << "refparity: " << corpusPath << " has no cases array\n";
    return 1;
  }

  ipvgo::search::playout::autokroos::Config cfg;
  cfg.useAiTweaks = true;

  struct Tally {
    long checked = 0;
    long mismatched = 0;
    std::string first;
  };
  Tally liberties;
  Tally territory;
  Tally scoreInfluence;
  Tally scoreImmediate;
  Tally eyes;
  Tally children;

  const auto expect = [](Tally &tally, bool ok, const std::string &detail) {
    ++tally.checked;
    if (ok)
      return;
    ++tally.mismatched;
    if (tally.first.empty())
      tally.first = detail;
  };

  int caseIndex = 0;
  for (const json &entry : corpus.at("cases")) {
    using ipvgo::search::playout::autokroos::Board;
    using ipvgo::search::playout::autokroos::kPoints;

    Board board{};
    const json &linear = entry.at("board");
    for (int i = 0; i < kPoints && i < static_cast<int>(linear.size()); ++i) {
      board[static_cast<size_t>(i)] =
          static_cast<int8_t>(linear.at(static_cast<size_t>(i)).get<int>());
    }
    const bool blackToPlay = entry.value("blackToPlay", true);
    const std::string where = "case " + std::to_string(caseIndex++) + " (" +
                              (blackToPlay ? "black" : "white") + " to play)";
    int8_t computedLiberties[kPoints];
    ipvgo::search::playout::autokroos::libertyCounts(board, computedLiberties);
    {
      bool ok = true;
      std::string detail;
      const json &want = entry.at("liberties");
      for (int i = 0; i < kPoints; ++i) {
        const int expected = want.at(static_cast<size_t>(i)).get<int>();
        if (computedLiberties[i] == expected || !ok)
          continue;
        ok = false;
        detail = where + ": liberties[" + std::to_string(i) + "] reference " +
                 std::to_string(expected) + ", engine " +
                 std::to_string(computedLiberties[i]);
      }
      expect(liberties, ok, detail);
    }

    int8_t computedTerritory[kPoints];
    ipvgo::search::playout::autokroos::influenceMap(board, computedTerritory);
    {
      bool ok = true;
      std::string detail;
      const json &want = entry.at("territory");
      for (int i = 0; i < kPoints; ++i) {
        const int expected = want.at(static_cast<size_t>(i)).get<int>();
        if (computedTerritory[i] == expected || !ok)
          continue;
        ok = false;
        detail = where + ": territory[" + std::to_string(i) + "] reference " +
                 std::to_string(expected) + ", engine " +
                 std::to_string(computedTerritory[i]);
      }
      expect(territory, ok, detail);
    }

    {
      const double expected = entry.at("scoreInfluence").get<double>();
      const double computed =
          ipvgo::search::playout::autokroos::terminalScore(board, false);
      expect(scoreInfluence, std::fabs(computed - expected) < 1e-9,
             where + ": scoreInfluence reference " + std::to_string(expected) +
                 ", engine " + std::to_string(computed));
    }
    {
      const double expected = entry.at("scoreImmediate").get<double>();
      const double computed =
          ipvgo::search::playout::autokroos::terminalScore(board, true);
      expect(scoreImmediate, std::fabs(computed - expected) < 1e-9,
             where + ": scoreImmediate reference " + std::to_string(expected) +
                 ", engine " + std::to_string(computed));
    }
    {
      const int expected = entry.at("whiteEyes").get<int>();
      const int computed =
          ipvgo::search::playout::autokroos::whiteEyeCount(board);
      expect(eyes, computed == expected,
             where + ": whiteEyes reference " + std::to_string(expected) +
                 ", engine " + std::to_string(computed));
    }

    std::vector<std::pair<int, int>> computedChildren;
    ipvgo::search::playout::autokroos::enumerateChildren(board, blackToPlay,
                                                         cfg, computedChildren);
    {
      const json &want = entry.at("children");
      bool ok = static_cast<int>(computedChildren.size()) ==
                static_cast<int>(want.size());
      std::string detail;
      if (!ok) {
        detail = where + ": child count reference " +
                 std::to_string(want.size()) + ", engine " +
                 std::to_string(computedChildren.size());
      }
      for (int i = 0; ok && i < static_cast<int>(want.size()); ++i) {
        const int expectedPos =
            want.at(static_cast<size_t>(i)).at(0).get<int>();
        const int expectedWeight =
            want.at(static_cast<size_t>(i)).at(1).get<int>();
        const auto &got = computedChildren[static_cast<size_t>(i)];
        if (got.first == expectedPos && got.second == expectedWeight)
          continue;
        ok = false;
        std::string rows;
        for (int row = 0; row < ipvgo::search::playout::autokroos::kSize;
             ++row) {
          rows += "\n           ";
          for (int column = 0;
               column < ipvgo::search::playout::autokroos::kSize; ++column) {
            const int8_t cell = board[static_cast<size_t>(
                column * ipvgo::search::playout::autokroos::kSize + row)];
            rows += cell == -1 ? '#' : cell == 0 ? '.' : cell == 1 ? 'X' : 'O';
          }
        }
        detail = where + ": child[" + std::to_string(i) + "] reference (" +
                 std::to_string(expectedPos) + "," +
                 std::to_string(expectedWeight) + "), engine (" +
                 std::to_string(got.first) + "," + std::to_string(got.second) +
                 ")" + rows;
      }
      expect(children, ok, detail);
    }
  }

  const Tally *all[] = {&liberties,      &territory, &scoreInfluence,
                        &scoreImmediate, &eyes,      &children};
  const char *names[] = {"liberties",      "territory", "scoreInfluence",
                         "scoreImmediate", "whiteEyes", "children"};
  long mismatched = 0;
  std::cout << "refparity: " << caseIndex << " cases from " << corpusPath
            << "\n";
  for (int i = 0; i < 6; ++i) {
    mismatched += all[i]->mismatched;
    std::cout << "  " << (all[i]->mismatched == 0 ? "ok   " : "FAIL ")
              << names[i] << ": " << all[i]->checked << " checked, "
              << all[i]->mismatched << " mismatched";
    if (!all[i]->first.empty())
      std::cout << "\n         first: " << all[i]->first;
    std::cout << "\n";
  }
  if (mismatched == 0) {
    std::cout << "REFPARITY PASSED\n";
    return 0;
  }
  std::cout << "REFPARITY FAILED\n";
  return 1;
}

int runPlayoutMove(const std::string &inPath, const std::string &outPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;

  const json out = computePlayoutMoveJson(req, nullptr);
  if (out.contains("error")) {
    std::cerr << "playoutmove: " << out["error"].get<std::string>() << "\n";
    return 1;
  }
  const std::string text = out.dump();
  if (!outPath.empty()) {
    std::ofstream fout(outPath);
    fout << text;
  } else {
    std::cout << text << "\n";
  }
  return 0;
}

// ---- pondering
// ---------------------------------------------------------------
//
// The game pads White's reply with a delay, and the opponent policy itself is
// instant, so the engine is idle for most of that wait. A "ponder" request
// tells it which move Black just played; it then searches the position after
// each of White's likeliest replies and keeps the answers. When the real
// request for the position that actually arose comes in, an identical search is
// already finished.
//
// The speculative request is built the way the game would report the position
// (newest history entry first, no passCount), so its position key matches the
// key of the real request exactly.

json boardToJson(const SimpleBoard &board) {
  json out = json::array();
  const int n = static_cast<int>(board.size());
  for (int x = 0; x < n; ++x)
    out.push_back(std::string(board.column(x), static_cast<size_t>(n)));
  return out;
}

// Everything in a request, other than the position, that changes what the
// search returns.
std::string searchConfigKey(const json &req) {
  static const char *const fields[] = {
      "depth",      "maxDepth",       "beam",          "whiteChildren",
      "whiteMass",  "endgameEmpties", "nodeBudget",    "threads",
      "budgetMs",   "whiteWorstCase", "adaptiveWidth", "nodeLimit",
      "iterations", "opponent",       "komi",          "playAs",
      "carry"};
  json key = json::object();
  for (const char *field : fields) {
    if (req.contains(field))
      key[field] = req.at(field);
  }
  return key.dump();
}

uint64_t ponderKey(const json &req) {
  const GameState state = stateFromRequest(req);
  return ipvgo::search::fnv1a64(
      ipvgo::search::positionKey(state),
      static_cast<uint64_t>(std::hash<std::string>{}(searchConfigKey(req))));
}

bool servedMoveAllowed(const json &req, const json &served) {
  const json &move = served.at("move");
  if (move.value("type", "") != "move")
    return true;
  const int N = static_cast<int>(req.at("board").size());
  return actionAllowed(req, N,
                       move.at("x").get<int>() * N + move.at("y").get<int>());
}

class Ponderer {
public:
  explicit Ponderer(ipvgo::search::SearchSession *session)
      : session_(session) {}
  ~Ponderer() { stop(); }

  // Results are only touched by the worker while it runs, so they are read
  // after stop().
  std::unordered_map<uint64_t, json> results;

  void start(const json &req) {
    stop();
    results.clear();
    worker_ = std::thread([this, req] {
      try {
        run(req);
      } catch (const std::exception &) {
        // Speculation is best effort; the real request recomputes anything
        // missing.
      }
    });
  }

  void stop() {
    if (worker_.joinable()) {
      cancel_.store(true);
      worker_.join();
    }
    cancel_.store(false);
  }

private:
  void run(const json &req) {
    const GameState state = stateFromRequest(req);
    if (whoseTurn(state) != Color::Black)
      return;

    const json &ourMove = req.at("ourMove");
    const bool blackMoved = ourMove.value("type", "") == "move";
    GameState afterBlack = state;
    if (blackMoved) {
      if (!makeMove(afterBlack, ourMove.at("x").get<int>(),
                    ourMove.at("y").get<int>(), Color::Black))
        return;
    } else {
      passTurn(afterBlack, Color::Black);
    }
    if (afterBlack.gameOver || whoseTurn(afterBlack) != Color::White)
      return;

    const ipvgo::game::ReplyDist policy =
        opponentReplyDistribution(afterBlack, Color::White, afterBlack.ai);
    // With seed timing the client knows White's reply in advance
    // (`expectReply`), so that position is searched first; the policy's likely
    // replies follow.
    ipvgo::game::ReplyDist dist;
    if (req.contains("expectReply") && req.at("expectReply").is_object()) {
      const json &expect = req.at("expectReply");
      ipvgo::game::WeightedReply first;
      first.passMove = expect.value("type", "") != "move";
      first.x = first.passMove ? -1 : expect.value("x", -1);
      first.y = first.passMove ? -1 : expect.value("y", -1);
      first.prob = 0.0;
      dist.replies.push_back(first);
    }
    for (const auto &reply : policy.replies) {
      const bool duplicate =
          !dist.replies.empty() &&
          dist.replies.front().passMove == reply.passMove &&
          (reply.passMove || (dist.replies.front().x == reply.x &&
                              dist.replies.front().y == reply.y));
      if (!duplicate)
        dist.replies.push_back(reply);
    }
    const int maxReplies = req.value("ponderReplies", 4);
    const double massGoal = req.value("ponderMass", 0.95);
    double mass = 0.0;
    int considered = 0;
    for (const auto &reply : dist.replies) {
      if (cancel_.load() || considered >= maxReplies || mass >= massGoal)
        return;
      mass += reply.prob;
      ++considered;
      if (reply.passMove)
        continue;
      GameState afterWhite = afterBlack;
      if (!makeMove(afterWhite, reply.x, reply.y, Color::White))
        continue;

      // The game stores the board from before each move, newest first.
      json history = json::array();
      history.push_back(boardToJson(afterBlack.board));
      if (blackMoved)
        history.push_back(boardToJson(state.board));
      if (req.contains("history")) {
        for (const auto &entry : req.at("history"))
          history.push_back(entry);
      }

      json next = req;
      // The seeds were for the move just made; the next move gets its own from
      // the client.
      for (const char *field :
           {"ponder", "ourMove", "validMoves", "passCount", "requestId",
            "whiteReplyCheck", "whiteSeeds", "expectReply"})
        next.erase(field);
      next["board"] = boardToJson(afterWhite.board);
      next["history"] = std::move(history);

      json out = computeExploitMoveJson(next, session_, &cancel_);
      if (out.contains("cancelled"))
        return;
      if (out.contains("error"))
        continue;
      out["ponder"] = true;
      out["replyProb"] = reply.prob;
      results[ponderKey(next)] = std::move(out);
    }
  }

  ipvgo::search::SearchSession *session_;
  std::atomic<bool> cancel_{false};
  std::thread worker_;
};

// Pondering for the playout engine is not a separate search: the graph already
// holds every position the reply can lead to, so "ponder" just means keep
// expanding it until the real request arrives. The next request stops this and
// descends into the child that the actual reply created.
class PlayoutPonderer {
public:
  explicit PlayoutPonderer(ipvgo::search::playout::PlayoutSession *session)
      : session_(session) {}
  ~PlayoutPonderer() { stop(); }

  void start(const json &req) {
    stop();
    worker_ = std::thread([this, req] {
      try {
        const GameState state = stateFromRequest(req);
        if (whoseTurn(state) != Color::Black)
          return;
        ipvgo::search::playout::PlayoutConfig cfg =
            playoutConfigFromRequest(req);
        cfg.komi = getKomi(state);
        cfg.cancel = &cancel_;
        // The move budget is a chunking hint here, not a limit: the request
        // that arrives next is what ends the ponder, with a wall-clock ceiling
        // as a backstop.
        cfg.playoutsPerMove = 1L << 30;
        if (cfg.timeLimitMs <= 0)
          cfg.timeLimitMs = 30000;
        ipvgo::search::playout::ponderPlayouts(state, cfg, *session_);
      } catch (const std::exception &) {
        // Speculation is best effort; the real request recomputes anything
        // missing.
      }
    });
  }

  void stop() {
    if (worker_.joinable()) {
      cancel_.store(true);
      worker_.join();
    }
    cancel_.store(false);
  }

private:
  ipvgo::search::playout::PlayoutSession *session_;
  std::atomic<bool> cancel_{false};
  std::thread worker_;
};

// One long-lived engine: reads one JSON request per line and answers on one
// line, keeping the search session alive so positions solved for an earlier
// move are not solved again. Requests may carry an "id" that is echoed back. A
// request with "ponder": true is acknowledged at once and searched in the
// background until the next request arrives.
int runEngineServer() {
  ipvgo::search::SearchSession session;
  ipvgo::search::playout::PlayoutSession playoutSession;
  Ponderer ponderer(&session);
  PlayoutPonderer playoutPonderer(&playoutSession);
  std::ios::sync_with_stdio(false);
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty())
      continue;
    json req;
    try {
      req = json::parse(line);
    } catch (const std::exception &err) {
      std::cout
          << json{{"error", std::string("bad request: ") + err.what()}}.dump()
          << "\n";
      std::cout.flush();
      continue;
    }
    const bool playout =
        req.value("engine", std::string("exploit")) == "playout";
    json out;
    if (req.value("ponder", false)) {
      if (playout) {
        playoutPonderer.start(req);
      } else {
        ponderer.start(req);
      }
      out = json{{"ponder", "started"}};
    } else if (playout) {
      ponderer.stop();
      playoutPonderer.stop();
      try {
        out = computePlayoutMoveJson(req, &playoutSession);
      } catch (const std::exception &err) {
        out = json{{"error", std::string("search failed: ") + err.what()}};
      }
    } else {
      playoutPonderer.stop();
      ponderer.stop();
      try {
        // A seeded request needs a plan for its own ticks, which a pondered
        // answer cannot have. It is searched again; the carry memo the ponder
        // filled makes that cheap.
        const bool seeded = req.contains("whiteSeeds") &&
                            req.at("whiteSeeds").is_array() &&
                            !req.at("whiteSeeds").empty();
        const auto hit = ponderer.results.find(ponderKey(req));
        if (!seeded && hit != ponderer.results.end() &&
            servedMoveAllowed(req, hit->second)) {
          out = hit->second;
          out["ponderHit"] = true;
          if (req.contains("history") && req.at("history").is_array()) {
            session.noteRequest(req.at("history").size());
          }
        }
      } catch (const std::exception &) {
        out = json();
      }
      ponderer.results.clear();
      if (out.is_null()) {
        try {
          out = computeExploitMoveJson(req, &session);
        } catch (const std::exception &err) {
          out = json{{"error", std::string("search failed: ") + err.what()}};
        }
      }
    }
    if (req.contains("id"))
      out["id"] = req["id"];
    std::cout << out.dump() << "\n";
    std::cout.flush();
  }
  return 0;
}

// ---- safety (static life analysis on one position) -------------------------

int runSafety(const std::string &inPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;
  const GameState state = stateFromRequest(req);
  const ChainSet cs = computeChains(state.board);
  const ipvgo::game::SafetyResult black =
      ipvgo::game::analyzeSafety(state.board, cs, Color::Black, true);
  const ipvgo::game::SafetyResult white =
      ipvgo::game::analyzeSafety(state.board, cs, Color::White, true);
  const ipvgo::search::EvalReport report = ipvgo::search::explainEval(state);

  auto label = [](ipvgo::game::SafetyLevel l) {
    switch (l) {
    case ipvgo::game::SafetyLevel::Benson:
      return "benson";
    case ipvgo::game::SafetyLevel::Vital:
      return "vital";
    default:
      return "-";
    }
  };

  std::cout << "chains:\n";
  for (int c = 0; c < cs.count; ++c) {
    const char colour = cs.chainColor[c];
    if (colour != 'X' && colour != 'O')
      continue;
    const auto &s = colour == 'X' ? black : white;
    std::cout << "  " << colour << " size=" << cs.members(c).size()
              << " libs=" << cs.libertyCount(c)
              << " safety=" << label(s.level(c)) << "\n";
  }
  std::cout << "benson chains: black=" << black.bensonChains
            << " white=" << white.bensonChains
            << "  (vital adds: black=" << black.vitalChains
            << " white=" << white.vitalChains << ")\n";
  std::cout << "rules lead (game-over score) = " << report.rulesLead << "\n";
  std::cout << "eval lead  (safety-discounted) = " << report.lead << "\n";
  std::cout << "win probability = " << report.winProbability
            << "  empties=" << report.empties << "\n";

  const ipvgo::game::Influence inf =
      ipvgo::game::computeInfluence(state.board, 5);
  std::cout << "influence: black=" << inf.black << " white=" << inf.white
            << " diff=" << inf.diff() << "  per-point-mean="
            << (static_cast<double>(inf.diff()) / (state.size * state.size))
            << "\n";
  if (std::getenv("IPVGO_INFLUENCE_MAP")) {
    for (int y = state.size - 1; y >= 0; --y) {
      std::cout << "  ";
      for (int x = 0; x < state.size; ++x) {
        const char stone = state.board[x][y];
        if (stone == '#' || stone == 'X' || stone == 'O') {
          std::cout << stone;
          continue;
        }
        const int v = inf.value[flatIndex(state.size, x, y)];
        std::cout << (v > 30    ? 'B'
                      : v > 8   ? 'b'
                      : v < -30 ? 'W'
                      : v < -8  ? 'w'
                                : '.');
      }
      std::cout << "\n";
    }
  }

  const bool ok =
      std::getenv("IPVGO_SAFETY_EXPECT_LEAD") == nullptr ||
      std::abs(report.lead -
               std::atof(std::getenv("IPVGO_SAFETY_EXPECT_LEAD"))) < 0.51;
  return ok ? 0 : 2;
}

// ---- replies (print the modelled opponent distribution) --------------------

int runReplies(const std::string &inPath) {
  std::ifstream in(inPath);
  if (!in) {
    std::cerr << "cannot open " << inPath << "\n";
    return 1;
  }
  json req;
  in >> req;
  const GameState state = stateFromRequest(req);
  const Color mover = oppositeColor(state.previousPlayer);
  const ipvgo::game::ReplyDist dist =
      ipvgo::game::opponentReplyDistribution(state, mover, state.ai);
  const int N = state.size;
  std::printf("mover=%c faction=%s replies=%zu\n", colorChar(mover),
              opponentName(state.ai).c_str(), dist.replies.size());
  for (const auto &r : dist.replies) {
    if (r.passMove)
      std::printf("  pass                p=%.6f\n", r.prob);
    else
      std::printf("  %d,%d               p=%.6f\n", r.x, r.y, r.prob);
  }
  (void)N;
  return 0;
}

// ---- exploitplay (exploiter Black vs scripted faction White) ---------------

// Stands in for the game's delay before White replies: while it runs, searches
// the positions White is likeliest to reach, as the server's Ponderer does, but
// in process so exploitplay can measure what pondering is worth.
class SimPonder {
public:
  ~SimPonder() { stop(); }
  std::unordered_map<uint64_t, ExploitResult> answers;

  void start(const GameState &afterBlack, ExploitConfig cfg,
             ipvgo::search::SearchSession *session, int maxReplies, bool deep) {
    stop();
    answers.clear();
    cfg.cancel = &cancel_;
    worker_ = std::thread([this, afterBlack, cfg, session, maxReplies, deep] {
      const ipvgo::game::ReplyDist dist =
          opponentReplyDistribution(afterBlack, Color::White, afterBlack.ai);
      std::vector<GameState> predicted;
      double mass = 0.0;
      for (const auto &reply : dist.replies) {
        if (static_cast<int>(predicted.size()) >= maxReplies || mass >= 0.95)
          break;
        mass += reply.prob;
        if (reply.passMove)
          continue;
        GameState next = afterBlack;
        if (!makeMove(next, reply.x, reply.y, Color::White))
          continue;
        const ExploitResult result = runExploiter(next, cfg, nullptr, session);
        if (result.cancelled)
          return;
        answers[ipvgo::search::positionKey(next)] = result;
        predicted.push_back(next);
      }
      if (!deep)
        return;
      for (int round = 1; round <= 6; ++round) {
        ExploitConfig bigger = cfg;
        const long scale = 1L << (2 * round);
        if (cfg.nodeLimit > 0)
          bigger.nodeLimit = cfg.nodeLimit * scale;
        else if (cfg.budgetMs > 0)
          bigger.budgetMs = cfg.budgetMs * static_cast<int>(scale);
        else
          return;
        for (const GameState &next : predicted) {
          const ExploitResult result =
              runExploiter(next, bigger, nullptr, session);
          if (result.cancelled)
            return;
          answers[ipvgo::search::positionKey(next)] = result;
        }
      }
    });
  }

  void stop() {
    if (worker_.joinable()) {
      cancel_.store(true);
      worker_.join();
    }
    cancel_.store(false);
  }

private:
  std::atomic<bool> cancel_{false};
  std::thread worker_;
};

int runExploitPlay(const std::string &opponentName, int size, int games,
                   int depth, uint64_t seed, bool fixedWhiteSeed, int beam = 0,
                   int whiteChildren = 0, long nodeLimitOverride = 0,
                   bool progressOverride = false) {
  const Opponent ai =
      parseOpponent(opponentName).value_or(Opponent::Netburners);
  // Every game draws from its own stream, derived from the run seed and the
  // game's index, so game k starts from the same board whatever the engine did
  // in games 0..k-1 - which is what lets two builds be compared on the same
  // openings - and IPVGO_GAME_OFFSET lets one run be split over several
  // processes.
  const uint64_t gameOffset =
      std::getenv("IPVGO_GAME_OFFSET")
          ? std::strtoull(std::getenv("IPVGO_GAME_OFFSET"), nullptr, 10)
          : 0u;
  const auto gameStream = [&](uint64_t gameIndex, uint64_t salt) {
    uint64_t z = (seed ? seed : 1) * 0x9E3779B97F4A7C15ull +
                 gameIndex * 0xBF58476D1CE4E5B9ull + salt;
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
  };
  // IPVGO_GAMELOG prints one line per game (result, score, moves, clock ticks)
  // for a script to aggregate.
  const bool gameLog = std::getenv("IPVGO_GAMELOG") != nullptr;
  // The play clock. White answers two game ticks after our move (three when it
  // falls through to its "reasonable move" pool, which sleeps once more), and
  // with probability IPVGO_SEED_SLIP our next move misses the first tick it
  // could have landed in.
  const double slipProb = std::getenv("IPVGO_SEED_SLIP")
                              ? std::atof(std::getenv("IPVGO_SEED_SLIP"))
                              : 0.15;

  ExploitConfig cfg;
  cfg.depth = depth;
  if (beam > 0)
    cfg.beam = beam;
  if (whiteChildren > 0)
    cfg.whiteChildren = whiteChildren;
  // Benchmark the configuration the game actually runs: the client sends
  // `iterations`, which becomes a node budget, and a node budget switches the
  // search to iterative deepening and makes the depth argument irrelevant.
  if (std::getenv("IPVGO_WHITE_WORST"))
    cfg.whiteWorstCase = true;
  if (std::getenv("IPVGO_FIXED_WIDTH"))
    cfg.adaptiveWidth = false;
  if (const char *limit = std::getenv("IPVGO_NODE_LIMIT")) {
    const long parsed = std::atol(limit);
    if (parsed > 0)
      cfg.nodeLimit = parsed;
  }
  if (nodeLimitOverride > 0)
    cfg.nodeLimit = nodeLimitOverride;
  if (const char *mass = std::getenv("IPVGO_WHITE_MASS"))
    cfg.whiteMass = std::atof(mass);
  // The in-game client verifies the root against every modelled reply.
  cfg.verifyRootReplies = std::getenv("IPVGO_VERIFY_ROOT") != nullptr;
  if (const char *threads = std::getenv("IPVGO_THREADS"))
    cfg.threads = std::atoi(threads);
  // Play uses the faster dynamic root scheduler. Set IPVGO_DETERMINISTIC=1 to
  // pin the round-robin split instead, which makes a run repeatable for an A/B
  // or a trace.
  cfg.deterministic = std::getenv("IPVGO_DETERMINISTIC") != nullptr;
  cfg.carry = std::getenv("IPVGO_CARRY") != nullptr;
  if (const char *cost = std::getenv("IPVGO_REPLY_DEPTH_COST"))
    cfg.replyDepthCost = std::max(0.0, std::atof(cost));
  if (const char *ceiling = std::getenv("IPVGO_MAXDEPTH"))
    cfg.maxDepth = std::max(1, std::atoi(ceiling));
  // Simulated White delay, and whether the idle time also keeps deepening.
  const int ponderMs = std::getenv("IPVGO_PONDER_MS")
                           ? std::atoi(std::getenv("IPVGO_PONDER_MS"))
                           : 0;
  // Seed play (IPVGO_SEED_WINDOW=K): Black knows White's RNG seed - the game
  // seeds it from the play clock, which only moves in 200 ms ticks - and picks
  // which of the next K ticks its move lands in. Later White replies are valued
  // as the best of IPVGO_SEED_CHOICE draws (default K): Black will get to pick
  // a tick again then. 0 = the seed is unknown.
  const int seedWindow =
      std::getenv("IPVGO_SEED_WINDOW")
          ? std::max(0, std::atoi(std::getenv("IPVGO_SEED_WINDOW")))
          : 0;
  if (seedWindow > 0) {
    const char *choice = std::getenv("IPVGO_SEED_CHOICE");
    cfg.whiteChoice =
        std::max(1, choice != nullptr ? std::atoi(choice) : seedWindow);
    if (const char *cost = std::getenv("IPVGO_SEED_WAITCOST"))
      cfg.seedWaitCost = std::atof(cost);
  }
  long seedPredictions = 0;
  long seedHits = 0;
  const int ponderReplies = std::getenv("IPVGO_PONDER_REPLIES")
                                ? std::atoi(std::getenv("IPVGO_PONDER_REPLIES"))
                                : 4;
  SimPonder ponder;
  long ponderHits = 0;
  long totalDepth = 0;

  int wins = 0;
  double totalBlackMs = 0.0;
  double totalMargin = 0.0;
  double totalBlackScore = 0.0;
  long totalTicks = 0;
  long totalWaits = 0;
  long totalMoves = 0;
  long totalNodes = 0;
  long totalMemoHits = 0;
  long totalMemoReused = 0;
  long totalReplyHits = 0;
  long totalCuts = 0;
  long lastCached = 0;
  long lastResets = 0;

  // One session for the whole run: a position solved for one move is not solved
  // again, and a new game drops it the same way the server does.
  ipvgo::search::SearchSession session;
  const bool useSession = std::getenv("IPVGO_NO_SESSION") == nullptr;
  // A long game set is otherwise a silent black box: report each game as it
  // ends, with a running total and an ETA, so a slow configuration is obvious
  // while it is running rather than an hour later.
  const bool progress =
      progressOverride || std::getenv("IPVGO_PROGRESS") != nullptr;
  const auto runStart = std::chrono::steady_clock::now();

  for (int g = 0; g < games; ++g) {
    const uint64_t gameIndex = gameOffset + static_cast<uint64_t>(g);
    std::mt19937_64 rng(gameStream(gameIndex, 0));
    std::mt19937_64 clockRng(gameStream(gameIndex, 0x5eedc10cull));
    const double clockMs = static_cast<double>(rng() % 30000000u);
    const uint64_t mathSeed = rng();
    MathRandom mathRng(mathSeed);
    GameState state = newBoardState(size, ai, true, clockMs, mathRng);
    // The play clock, in whole ticks like Player.totalPlaytime: `nowTick` is
    // the first tick our next move can land in.
    long nowTick = static_cast<long>(clockRng() % 150000u);
    const long startTick = nowTick;
    long gameWaits = 0;
    const double gameMsBefore = totalBlackMs;
    // IPVGO_MOVECAP overrides the built-in size*size*4 cap (100 Black moves on
    // 5x5). A game that reaches the cap is scored as if it had ended, so the
    // default silently decides long games on the spot score; the override
    // exists to measure that.
    const char *capEnv = std::getenv("IPVGO_MOVECAP");
    const int moveCap =
        capEnv != nullptr ? std::max(1, std::atoi(capEnv)) : size * size * 4;
    int gameMoves = 0;

    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      if (whoseTurn(state) != Color::Black) {
        std::cerr << "exploitplay: expected Black to move\n";
        return 1;
      }

      if (useSession)
        session.noteRequest(static_cast<size_t>(state.previousBoards.size()));

      // Seed play: the ticks our move could land in, as the in-game client
      // would offer them.
      if (seedWindow > 0) {
        cfg.whiteSeeds.clear();
        // A move landing in tick t is answered with the next tick's playtime as
        // the seed.
        for (int j = 0; j < seedWindow; ++j)
          cfg.whiteSeeds.push_back(200.0 *
                                   static_cast<double>(nowTick + j + 1));
      }

      const auto t0 = std::chrono::steady_clock::now();
      ExploitResult search;
      const auto hit = ponder.answers.find(ipvgo::search::positionKey(state));
      if (ponderMs > 0 && hit != ponder.answers.end()) {
        search = hit->second;
        search.nodes = 0;
        search.memoHits = search.memoReusedHits = 0;
        ++ponderHits;
      } else {
        search =
            runExploiter(state, cfg, nullptr, useSession ? &session : nullptr);
      }
      totalDepth += search.depth;
      totalBlackMs += std::chrono::duration<double, std::milli>(
                          std::chrono::steady_clock::now() - t0)
                          .count();
      totalNodes += search.nodes;
      totalMemoHits += search.memoHits;
      totalMemoReused += search.memoReusedHits;
      totalReplyHits += search.replyHits;
      totalCuts += search.budgetCuts;
      lastCached = search.cachedEntries;
      lastResets = search.sessionResets;

      const int action = search.bestAction;
      const bool explain = std::getenv("IPVGO_EXPLAIN") != nullptr;
      // Reply distribution White faces after Black's chosen move, kept for the
      // "what did the opponent do" line below.
      ipvgo::game::ReplyDist afterBlack;
      if (explain) {
        std::cout << "  g" << g << " m" << m << " BLACK played ";
        if (action == ipvgo::search::passAction(size))
          std::cout << "pass";
        else
          std::cout << (action / size) << "," << (action % size);
        const Score probe = getScore(state);
        std::cout << "  p(win)=" << reportedValue(search.value)
                  << "  lead=" << (probe.blackSum - probe.whiteSum)
                  << "  depth=" << search.depth << " nodes=" << search.nodes
                  << "\n";

        int shown = 0;
        for (const auto &[alt, value] : search.rootScores) {
          if (shown++ >= 4)
            break;
          std::cout << "      considered ";
          if (alt == ipvgo::search::passAction(size))
            std::cout << "  pass";
          else
            std::cout << (alt / size) << "," << (alt % size);
          std::cout << "  p(win)=" << value << "\n";
        }

        GameState after = state;
        if (action == ipvgo::search::passAction(size))
          passTurn(after, Color::Black);
        else if (!makeMove(after, action / size, action % size, Color::Black))
          passTurn(after, Color::Black);
        if (!after.gameOver)
          afterBlack =
              ipvgo::game::opponentReplyDistribution(after, Color::White, ai);
        shown = 0;
        for (const auto &r : afterBlack.replies) {
          if (shown++ >= 4)
            break;
          std::cout << "      White likely  ";
          if (r.passMove)
            std::cout << "pass";
          else
            std::cout << r.x << "," << r.y;
          std::cout << "  p=" << r.prob << "\n";
        }
      }
      if (std::getenv("IPVGO_TRACE")) {
        const Score probe = getScore(state);
        int empties = 0;
        for (int x = 0; x < state.size; ++x) {
          for (int y = 0; y < state.size; ++y)
            empties += state.board[x][y] == '.' ? 1 : 0;
        }
        std::cout << "  g" << g << " m" << m << " B ";
        if (action == ipvgo::search::passAction(size))
          std::cout << "pass";
        else
          std::cout << (action / size) << "," << (action % size);
        std::cout << " v=" << reportedValue(search.value)
                  << " nodes=" << search.nodes << " score=" << probe.blackSum
                  << ":" << probe.whiteSum << " e=" << empties << "\n";
        if (std::getenv("IPVGO_TRACE_BOARD")) {
          std::cout << "  pos g" << g << " m" << m << " [";
          for (int x = 0; x < size; ++x) {
            std::cout << (x ? "," : "") << "\""
                      << std::string(state.board[x].data(),
                                     static_cast<size_t>(size))
                      << "\"";
          }
          std::cout << "]\n";
        }
      }
      if (action == ipvgo::search::passAction(size)) {
        passTurn(state, Color::Black);
      } else if (!makeMove(state, action / size, action % size, Color::Black)) {
        passTurn(state, Color::Black);
      }
      ++totalMoves;
      ++gameMoves;
      if (state.gameOver)
        break;

      if (ponderMs > 0) {
        ponder.start(state, cfg, useSession ? &session : nullptr, ponderReplies,
                     cfg.carry);
        std::this_thread::sleep_for(std::chrono::milliseconds(ponderMs));
        ponder.stop();
      }
      // A real game reseeds the faction AI from Player.totalPlaytime every
      // move. In seed play that is the tick Black chose to land in; the clock
      // then moves on by the time White and the next search take, a few ticks.
      double whiteSeed =
          fixedWhiteSeed ? 0.0 : static_cast<double>(rng() % 30000000u);
      int predicted = -2;
      long submitTick = nowTick;
      if (seedWindow > 0) {
        whiteSeed = search.seedPlan.empty()
                        ? 200.0 * static_cast<double>(nowTick + 1)
                        : search.seedPlan.front().seedMs;
        if (!search.seedPlan.empty() &&
            search.seedPlan.front().replyProb >= 1.0) {
          predicted = search.seedPlan.front().replyAction;
        }
        submitTick = std::lround(whiteSeed / 200.0) - 1;
      }
      bool usedFallback = false;
      const Play wp =
          getMove(state, Color::White, ai, whiteSeed, mathRng, &usedFallback);
      gameWaits += submitTick - nowTick;
      {
        const long whiteTicks =
            (wp.type != PlayType::Pass && usedFallback) ? 3 : 2;
        const bool slip = std::uniform_real_distribution<double>(0.0, 1.0)(
                              clockRng) < slipProb;
        nowTick = submitTick + whiteTicks + (slip ? 1 : 0);
      }
      if (predicted != -2) {
        const int actual = wp.type == PlayType::Pass
                               ? ipvgo::search::passAction(size)
                               : wp.x * size + wp.y;
        ++seedPredictions;
        if (actual == predicted)
          ++seedHits;
      }
      if (explain) {
        double actual = 0.0;
        for (const auto &r : afterBlack.replies) {
          const bool same = wp.type == PlayType::Pass
                                ? r.passMove
                                : (!r.passMove && r.x == wp.x && r.y == wp.y);
          if (same) {
            actual = r.prob;
            break;
          }
        }
        std::cout << "      WHITE played  ";
        if (wp.type == PlayType::Pass)
          std::cout << "pass";
        else
          std::cout << wp.x << "," << wp.y;
        std::cout << "  p=" << actual << "  (model covers "
                  << afterBlack.replies.size() << " points)\n";
      }
      if (std::getenv("IPVGO_TRACE")) {
        std::cout << "      W ";
        if (wp.type == PlayType::Pass)
          std::cout << "pass";
        else
          std::cout << wp.x << "," << wp.y;
        std::cout << "\n";
      }
      if (wp.type == PlayType::Pass) {
        passTurn(state, Color::White);
      } else if (!makeMove(state, wp.x, wp.y, Color::White)) {
        passTurn(state, Color::White);
      }
      if (state.gameOver)
        break;
    }

    const Score sc = getScore(state);
    if (blackWins(sc))
      ++wins;
    totalMargin += sc.blackSum - sc.whiteSum;
    totalBlackScore += sc.blackSum;
    totalTicks += nowTick - startTick;
    totalWaits += gameWaits;
    if (gameLog) {
      std::printf("game idx=%llu win=%d black=%g white=%g moves=%d ticks=%ld "
                  "waits=%ld ms=%.2f\n",
                  static_cast<unsigned long long>(gameIndex),
                  blackWins(sc) ? 1 : 0, sc.blackSum, sc.whiteSum, gameMoves,
                  nowTick - startTick, gameWaits, totalBlackMs - gameMsBefore);
    }
    if (progress) {
      const double elapsed = std::chrono::duration<double>(
                                 std::chrono::steady_clock::now() - runStart)
                                 .count();
      const double perGame = elapsed / static_cast<double>(g + 1);
      const double eta = perGame * static_cast<double>(games - g - 1);
      std::fprintf(stderr,
                   "  game %d/%d  %s %+6.1f  wins=%d  moves=%d  %.0fs elapsed, "
                   "~%.0fs left\n",
                   g + 1, games, blackWins(sc) ? "WIN " : "LOSS",
                   sc.blackSum - sc.whiteSum, wins, gameMoves, elapsed, eta);
      std::fflush(stderr);
    }
    if (std::getenv("IPVGO_TRACE")) {
      std::cout << "  game " << g << " black=" << sc.blackSum
                << " white=" << sc.whiteSum
                << " margin=" << (sc.blackSum - sc.whiteSum)
                << " blackMoves=" << gameMoves << "\n";
      if (!blackWins(sc))
        printBoard(state.board);
    }
  }

  const double avgMs =
      totalMoves > 0 ? totalBlackMs / static_cast<double>(totalMoves) : 0.0;
  const double winPct = 100.0 * wins / std::max(games, 1);
  const double avgMargin =
      games > 0 ? totalMargin / static_cast<double>(games) : 0.0;
  std::cout
      << "exploitplay: " << opponentName << " " << size << "x" << size << " "
      << "wins=" << wins << "/" << games << " (" << winPct << "%) "
      << "depth=" << depth << " beam=" << cfg.beam
      << " whiteChildren=" << cfg.whiteChildren << " avgBlackThinkMs=" << avgMs
      << " avgMargin=" << avgMargin << " avgDepth="
      << (totalMoves > 0 ? static_cast<double>(totalDepth) /
                               static_cast<double>(totalMoves)
                         : 0.0)
      << " ponderHits=" << ponderHits << "/" << totalMoves << " avgBlackScore="
      << (games > 0 ? totalBlackScore / static_cast<double>(games) : 0.0)
      << " avgMoves="
      << (games > 0
              ? static_cast<double>(totalMoves) / static_cast<double>(games)
              : 0.0)
      << " avgTicks="
      << (games > 0
              ? static_cast<double>(totalTicks) / static_cast<double>(games)
              : 0.0)
      << " avgWaits="
      << (games > 0
              ? static_cast<double>(totalWaits) / static_cast<double>(games)
              : 0.0)
      << "\n";
  if (seedWindow > 0) {
    std::cout << "exploitplay: seedWindow=" << seedWindow
              << " whiteChoice=" << cfg.whiteChoice << " predicted=" << seedHits
              << "/" << seedPredictions << "\n";
  }
  if (std::getenv("IPVGO_CACHE_STATS")) {
    const double hitPct = totalNodes > 0
                              ? 100.0 * static_cast<double>(totalMemoHits) /
                                    static_cast<double>(totalNodes)
                              : 0.0;
    const double reusePct = totalMemoHits > 0
                                ? 100.0 * static_cast<double>(totalMemoReused) /
                                      static_cast<double>(totalMemoHits)
                                : 0.0;
    std::cout << "exploitplay: cache nodes=" << totalNodes
              << " memoHits=" << totalMemoHits << " (" << hitPct
              << "%) of which crossMove=" << totalMemoReused << " (" << reusePct
              << "%)"
              << " replyHits=" << totalReplyHits << " budgetCuts=" << totalCuts
              << " think_ms=" << static_cast<long>(totalBlackMs)
              << " moves=" << totalMoves << " cached=" << lastCached
              << " resets=" << lastResets << "\n";
  }
  return wins == games ? 0 : 1;
}

// ---- playoutplay (playout engine Black vs scripted faction White) ---------

int runPlayoutPlay(const std::string &opponentName, int size, int games,
                   long playouts, uint64_t seed, int threads, bool baseline) {
  if (size != ipvgo::search::playout::kSize) {
    std::cerr
        << "playoutplay: the playout engine plays 5x5 boards only (asked for "
        << size << "x" << size << ")\n";
    return 2;
  }
  const Opponent ai =
      parseOpponent(opponentName).value_or(Opponent::Netburners);
  std::mt19937_64 rng(seed ? seed : 1);

  ipvgo::search::playout::PlayoutConfig cfg;
  cfg.playoutsPerMove = playouts > 0 ? playouts : 10000;
  // This is the A/B harness, so it runs one worker unless asked otherwise: a
  // single tree is the only configuration that reproduces exactly, which is
  // what makes `playoutplay` and `baselineplay` comparable line for line. Pass
  // a thread count to measure how it scales.
  cfg.threads = threads;

  int wins = 0;
  long totalMoves = 0;
  long totalPasses = 0;
  long totalPlayouts = 0;
  long totalNodes = 0;
  double totalBlackMs = 0.0;
  double totalMargin = 0.0;

  ipvgo::search::playout::PlayoutSession session;

  for (int g = 0; g < games; ++g) {
    // A new game is a new board: different obstacles, different history.
    session.clear();
    MathRandom mathRng(rng());
    GameState state = newBoardState(
        size, ai, true, static_cast<double>(rng() % 30000000u), mathRng);
    const int moveCap = size * size * 4;

    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      if (whoseTurn(state) != Color::Black)
        break;

      cfg.komi = getKomi(state);
      const auto t0 = std::chrono::steady_clock::now();
      const ipvgo::search::playout::PlayoutResult result =
          baseline
              ? ipvgo::search::playout::runAutokroosBaseline(state, cfg)
              : ipvgo::search::playout::runPlayoutSearch(state, cfg, &session);
      totalBlackMs += std::chrono::duration<double, std::milli>(
                          std::chrono::steady_clock::now() - t0)
                          .count();
      totalNodes += result.nodes;
      totalPlayouts += result.playouts;
      ++totalMoves;
      const bool passed = result.bestAction == ipvgo::search::passAction(size);
      if (passed)
        ++totalPasses;
      if (std::getenv("IPVGO_TRACE") != nullptr) {
        std::fprintf(
            stderr,
            "  [%d] move %d: action=%d value=%.4f playouts=%ld nodes=%ld\n", g,
            m + 1, result.bestAction, result.value, result.playouts,
            result.nodes);
      }

      if (passed) {
        passTurn(state, Color::Black);
      } else if (!makeMove(state, result.bestAction / size,
                           result.bestAction % size, Color::Black)) {
        passTurn(state, Color::Black);
      }
      if (state.gameOver)
        break;

      const Play whitePlay =
          getMove(state, Color::White, ai,
                  static_cast<double>(rng() % 30000000u), mathRng);
      if (whitePlay.type == PlayType::Pass) {
        passTurn(state, Color::White);
      } else if (!makeMove(state, whitePlay.x, whitePlay.y, Color::White)) {
        passTurn(state, Color::White);
      }
    }

    const Score sc = getScore(state);
    if (blackWins(sc))
      ++wins;
    totalMargin += sc.blackSum - sc.whiteSum;
  }

  const double avgMs =
      totalMoves > 0 ? totalBlackMs / static_cast<double>(totalMoves) : 0.0;
  const double winPct = 100.0 * static_cast<double>(wins) /
                        static_cast<double>(std::max(games, 1));
  const double avgMargin =
      games > 0 ? totalMargin / static_cast<double>(games) : 0.0;
  std::cout << (baseline ? "baselineplay" : "playoutplay") << ": "
            << opponentName << " " << size << "x" << size << " wins=" << wins
            << "/" << games << " (" << winPct
            << "%) playouts/move=" << cfg.playoutsPerMove
            << " avgBlackThinkMs=" << avgMs << " avgMargin=" << avgMargin
            << " passes=" << totalPasses << "/" << totalMoves
            << " avgPlayoutsPerMove="
            << (totalMoves > 0 ? static_cast<double>(totalPlayouts) /
                                     static_cast<double>(totalMoves)
                               : 0.0)
            << " avgNodesPerMove="
            << (totalMoves > 0 ? static_cast<double>(totalNodes) /
                                     static_cast<double>(totalMoves)
                               : 0.0)
            << "\n";
  return wins == games ? 0 : 1;
}

// ---- policycheck (reply distribution vs sampled getMove) -------------------

int runPolicyCheck(const std::string &opponentName, int size, int samples,
                   uint64_t seed) {
  const Opponent ai =
      parseOpponent(opponentName).value_or(Opponent::Netburners);
  std::mt19937_64 rng(seed ? seed : 1);

  double maxTv = 0.0;
  double sumTv = 0.0;
  int positions = 0;

  for (int p = 0; p < 4; ++p) {
    MathRandom mathRng(rng());
    GameState state = newBoardState(
        size, ai, true, static_cast<double>(rng() % 30000000u), mathRng);
    for (int m = 0; m < 8 && !state.gameOver; ++m) {
      if (whoseTurn(state) != Color::Black)
        break;
      const auto blackMoves = getAllValidMoves(state, Color::Black);
      if (blackMoves.empty())
        break;
      const auto [bx, by] = blackMoves[rng() % blackMoves.size()];
      makeMove(state, bx, by, Color::Black);
      if (state.gameOver)
        break;
      // Stop on White to move so the sampled policy is the one being modeled.
      if (m == 7)
        break;

      const Play wp = getMove(state, Color::White, ai,
                              static_cast<double>(rng() % 30000000u), mathRng);
      if (wp.type == PlayType::Pass) {
        passTurn(state, Color::White);
      } else if (!makeMove(state, wp.x, wp.y, Color::White)) {
        passTurn(state, Color::White);
      }
    }
    if (state.gameOver || whoseTurn(state) != Color::White)
      continue;

    const ReplyDist dist = opponentReplyDistribution(state, Color::White, ai);
    std::unordered_map<int, double> modeled;
    for (const auto &reply : dist.replies) {
      const int action = reply.passMove ? -1 : reply.x * size + reply.y;
      modeled[action] += reply.prob;
    }

    std::unordered_map<int, double> empirical;
    for (int s = 0; s < samples; ++s) {
      const Play wp = getMove(state, Color::White, ai,
                              static_cast<double>(rng() % 30000000u), mathRng);
      const int action = wp.type == PlayType::Pass ? -1 : wp.x * size + wp.y;
      empirical[action] += 1.0;
    }

    double tv = 0.0;
    for (const auto &[action, count] : empirical) {
      const double p = count / static_cast<double>(samples);
      const auto it = modeled.find(action);
      tv += std::fabs(p - (it == modeled.end() ? 0.0 : it->second));
    }
    for (const auto &[action, prob] : modeled) {
      if (!empirical.count(action))
        tv += prob;
    }
    tv /= 2.0;

    maxTv = std::max(maxTv, tv);
    sumTv += tv;
    ++positions;
  }

  if (positions == 0) {
    std::cerr << "policycheck: no positions sampled\n";
    return 1;
  }
  std::cout << "policycheck: " << opponentName << " size=" << size
            << " positions=" << positions << " samples=" << samples
            << " maxTV=" << maxTv << " avgTV=" << (sumTv / positions) << "\n";
  return maxTv < 0.1 ? 0 : 1;
}

// Shared by `bench` (--key=value) and `benchjson` (JSON keys) so both entry
// points accept the same search knobs.
bool applyTuningOption(BenchOptions &options, const std::string &key,
                       const std::string &value) {
  if (key == "beam")
    options.beam = std::stoi(value);
  else if (key == "white-children" || key == "whiteChildren")
    options.whiteChildren = std::stoi(value);
  else if (key == "white-mass" || key == "whiteMass")
    options.whiteMass = std::stod(value);
  else if (key == "endgame-empties" || key == "endgameEmpties")
    options.endgameEmpties = std::stoi(value);
  else if (key == "node-budget" || key == "nodeBudget")
    options.nodeBudget = std::stol(value);
  else if (key == "max-depth" || key == "maxDepth")
    options.maxDepth = std::stoi(value);
  else if (key == "depth")
    options.depth = std::stoi(value);
  else if (key == "threads")
    options.threads = std::stoi(value);
  else if (key == "engine")
    options.playoutEngine = value == "playout" || value == "playouts";
  else if (key == "parallel" || key == "parallelGames")
    options.gamesInParallel = std::stoi(value);
  else if (key == "cheat-cap" || key == "cheatMaxAttempts")
    options.cheatMaxAttempts = std::clamp(std::stoi(value), 0, 99);
  else if (key == "cheat-losing" || key == "cheatLosingGate")
    options.cheatLosingGate = value != "0" && value != "false";
  else
    return false;
  return true;
}

// "20000i" is a node budget; a plain number is milliseconds.
void applyBudget(BenchOptions &options, const std::string &budget) {
  if (!budget.empty() && (budget.back() == 'i' || budget.back() == 'n')) {
    options.iterations = std::stol(budget.substr(0, budget.size() - 1));
    options.budgetMs = 0;
  } else {
    options.budgetMs = std::stoi(budget);
  }
}

} // namespace

// ---- fuzz: self-consistency over full games -------------------------------

int runFuzz(int games, uint64_t seed) {
  std::mt19937_64 rng(seed);
  const std::vector<int> sizes = {5, 7, 9, 13};
  const std::vector<Opponent> factions = {
      Opponent::Netburners, Opponent::SlumSnakes, Opponent::TheBlackHand,
      Opponent::Tetrads,    Opponent::Daedalus,   Opponent::Illuminati};
  long anomalies = 0;
  long totalMoves = 0;

  for (int g = 0; g < games; ++g) {
    const int size = sizes[rng() % sizes.size()];
    const Opponent ai = factions[rng() % factions.size()];
    const double seedMs = static_cast<double>(rng() % 30000000);
    MathRandom mr(rng());
    GameState state = newBoardState(size, ai, true, seedMs, mr);

    const int moveCap = size * size * 4;
    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      // Black (player) plays a random legal move, else passes.
      const std::vector<std::pair<int, int>> blackMoves =
          getAllValidMoves(state, Color::Black);
      if (blackMoves.empty()) {
        passTurn(state, Color::Black);
      } else {
        const auto [bx, by] = blackMoves[rng() % blackMoves.size()];
        if (!makeMove(state, bx, by, Color::Black)) {
          ++anomalies;
          std::cerr
              << "fuzz: getAllValidMoves returned an unplayable Black move\n";
        }
        ++totalMoves;
      }
      if (state.gameOver)
        break;

      // White (faction AI) responds; its move must be legal.
      const double whiteSeed = static_cast<double>(rng() % 30000000);
      MathRandom wmr(rng());
      const Play wp = getMove(state, Color::White, ai, whiteSeed, wmr);
      if (wp.type == PlayType::Pass) {
        passTurn(state, Color::White);
      } else {
        if (evaluateIfMoveIsValid(state, wp.x, wp.y, Color::White) !=
            Validity::Valid) {
          ++anomalies;
          std::cerr << "fuzz: faction " << opponentName(ai)
                    << " produced an illegal move at " << wp.x << "," << wp.y
                    << "\n";
        } else if (!makeMove(state, wp.x, wp.y, Color::White)) {
          ++anomalies;
          std::cerr
              << "fuzz: makeMove rejected a supposedly valid White move\n";
        }
        ++totalMoves;
      }

      // Superko invariant: current board must not appear in prior history.
      if (state.previousBoards.contains(state.board)) {
        ++anomalies;
        std::cerr << "fuzz: superko violated (current board seen in history)\n";
        break;
      }
    }

    const Score sc = getScore(state);
    if (sc.blackSum < 0 || sc.whiteSum < 0) {
      ++anomalies;
      std::cerr << "fuzz: negative score\n";
    }
  }

  std::cout << "fuzz: " << games << " games, " << totalMoves << " moves, "
            << anomalies << " anomalies\n";
  return anomalies ? 1 : 0;
}

// ---- eyetest: the incremental eye totals against the board-wide analysis
// -----
//
// getEyeCreationMoves() derives the eye totals after a candidate move from the
// summary of the position before it. That is only sound if it agrees with the
// board-wide analysis on every point of every position, so this walks seeded
// games and compares the two for both colours at every empty point.
// seedcheck: the seeded reply model against getMove() and against the policy
// distribution. For random positions and random tick seeds, getMove()'s move
// (with a random defend tie-break) must be one of the seeded replies for that
// seed, and every seeded reply must be in the policy distribution - otherwise
// the search would plan around a reply the game cannot play, or the two models
// of the same AI would disagree.
int runSeedCheck(int games, uint64_t seed) {
  std::mt19937_64 rng(seed);
  const std::vector<int> sizes = {5, 7, 9, 13};
  const std::vector<Opponent> factions = {
      Opponent::Netburners, Opponent::SlumSnakes, Opponent::TheBlackHand,
      Opponent::Tetrads,    Opponent::Daedalus,   Opponent::Illuminati};
  long checked = 0;
  long notSeeded = 0;
  long notInPolicy = 0;
  long split = 0;
  for (int g = 0; g < games; ++g) {
    const int size = sizes[rng() % sizes.size()];
    const Opponent ai = factions[rng() % factions.size()];
    MathRandom mr(rng());
    GameState state = newBoardState(size, ai, true,
                                    static_cast<double>(rng() % 30000000), mr);
    const int moveCap = size * size * 4;
    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      if (whoseTurn(state) == Color::Black) {
        const std::vector<std::pair<int, int>> moves =
            getAllValidMoves(state, Color::Black);
        if (moves.empty()) {
          passTurn(state, Color::Black);
        } else {
          const auto [bx, by] = moves[rng() % moves.size()];
          if (!makeMove(state, bx, by, Color::Black))
            passTurn(state, Color::Black);
        }
        continue;
      }
      std::vector<double> seeds;
      const double base = 200.0 * static_cast<double>(rng() % 150000u);
      for (int t = 0; t < 8; ++t)
        seeds.push_back(base + 200.0 * t);
      const std::vector<ReplyDist> seeded =
          seededReplyDistributions(state, Color::White, ai, seeds);
      const ReplyDist policy =
          opponentReplyDistribution(state, Color::White, ai);
      const auto inDist = [](const ReplyDist &dist, bool pass, int x, int y) {
        for (const auto &r : dist.replies) {
          if (r.passMove == pass && (pass || (r.x == x && r.y == y)))
            return true;
        }
        return false;
      };
      for (size_t t = 0; t < seeds.size(); ++t) {
        MathRandom tie(rng());
        const Play play = getMove(state, Color::White, ai, seeds[t], tie);
        const bool pass = play.type != PlayType::Move;
        ++checked;
        if (seeded[t].replies.size() > 1)
          ++split;
        if (!inDist(seeded[t], pass, play.x, play.y)) {
          if (++notSeeded <= 5) {
            std::cerr << "seedcheck: getMove "
                      << (pass ? std::string("pass")
                               : std::to_string(play.x) + "," +
                                     std::to_string(play.y))
                      << " missing from the seeded replies, "
                      << opponentName(ai) << " " << size << "x" << size
                      << " seed " << seeds[t] << "\n"
                      << boardString(state.board) << "\n";
          }
        }
        for (const auto &r : seeded[t].replies) {
          if (inDist(policy, r.passMove, r.x, r.y))
            continue;
          if (++notInPolicy <= 5) {
            std::cerr << "seedcheck: seeded reply "
                      << (r.passMove
                              ? std::string("pass")
                              : std::to_string(r.x) + "," + std::to_string(r.y))
                      << " missing from the policy distribution, "
                      << opponentName(ai) << " " << size << "x" << size << "\n"
                      << boardString(state.board) << "\n";
          }
        }
      }
      // Advance with the reply of the first seed, as a game would.
      MathRandom tie(rng());
      const Play wp = getMove(state, Color::White, ai, seeds[0], tie);
      if (wp.type != PlayType::Move ||
          !makeMove(state, wp.x, wp.y, Color::White))
        passTurn(state, Color::White);
    }
  }
  std::cout << "seedcheck: " << checked << " seeded replies, " << notSeeded
            << " getMove misses, " << notInPolicy
            << " outside the policy distribution, " << split
            << " split by a defend tie\n";
  return notSeeded == 0 && notInPolicy == 0 ? 0 : 1;
}

int runEyeTest(int games, uint64_t seed) {
  std::mt19937_64 rng(seed);
  const std::vector<int> sizes = {5, 7, 9, 13};
  const std::vector<Opponent> factions = {
      Opponent::Netburners, Opponent::SlumSnakes, Opponent::TheBlackHand,
      Opponent::Tetrads,    Opponent::Daedalus,   Opponent::Illuminati};
  long checked = 0;
  long fastPath = 0;
  long mismatches = 0;
  long bailInput = 0;
  long bailCapture = 0;
  long bailEncircledBase = 0;
  long bailEncircledNew = 0;

  for (int g = 0; g < games; ++g) {
    const int size = sizes[rng() % sizes.size()];
    const Opponent ai = factions[rng() % factions.size()];
    const double seedMs = static_cast<double>(rng() % 30000000);
    MathRandom mr(rng());
    GameState state = newBoardState(size, ai, true, seedMs, mr);

    const int moveCap = size * size * 4;
    for (int m = 0; m < moveCap && !state.gameOver; ++m) {
      // Both colours at every empty point: the incremental path is used for
      // White (the faction's own eyes) and for Black (eye blocking), so neither
      // side may be taken on trust.
      for (const Color side : {Color::White, Color::Black}) {
        const ChainSet cs = computeChains(state.board);
        const EyeBoardSummary before = summarizeEyes(state.board, cs, side);
        const double maxSize = eyeCandidateMaxSize(state.board);
        // The container-free summary against the eye map it replaced.
        int refLiving = 0;
        int refEyes = 0;
        {
          const EyeMap em = getAllEyesByChainId(state.board, side);
          for (const auto &[chainIdx, emptyChains] : em.eyes) {
            (void)chainIdx;
            if (!emptyChains.empty())
              ++refEyes;
            if (emptyChains.size() >= 2)
              ++refLiving;
          }
        }
        if (refLiving != before.totals.livingGroups ||
            refEyes != before.totals.eyeCount) {
          ++mismatches;
          if (mismatches <= 3) {
            std::cerr << "eyetest: summarizeEyes disagrees at game " << g
                      << " move " << m << " " << opponentName(ai) << " size "
                      << size << " "
                      << (side == Color::Black ? "black" : "white")
                      << ": summary " << before.totals.eyeCount << "/"
                      << before.totals.livingGroups << ", eye map " << refEyes
                      << "/" << refLiving << "\n"
                      << boardString(state.board) << "\n";
          }
        }
        for (int x = 0; x < size; ++x) {
          for (int y = 0; y < size; ++y) {
            if (state.board[x][y] != '.')
              continue;
            if (evaluateIfMoveIsValid(state, x, y, side) != Validity::Valid)
              continue;
            ++checked;
            EyeTotals incremental;
            EyeBail bail = EyeBail::None;
            if (!eyeTotalsAfterMove(state.board, cs, before, side, x, y,
                                    maxSize, incremental, &bail)) {
              switch (bail) {
              case EyeBail::Capture:
                ++bailCapture;
                break;
              case EyeBail::EncircledBase:
                ++bailEncircledBase;
                break;
              case EyeBail::EncircledNew:
                ++bailEncircledNew;
                break;
              default:
                ++bailInput;
                break;
              }
              continue;
            }
            ++fastPath;
            const SimpleBoard eval =
                evaluateMoveResult(state.board, x, y, side);
            const EyeTotals full =
                summarizeEyes(eval, computeChains(eval), side).totals;
            if (incremental.eyeCount != full.eyeCount ||
                incremental.livingGroups != full.livingGroups) {
              ++mismatches;
              if (mismatches <= 3) {
                std::cerr << "eyetest: mismatch at game " << g << " move " << m
                          << " " << opponentName(ai) << " size " << size << " ("
                          << x << "," << y << ") "
                          << (side == Color::Black ? "black" : "white")
                          << ": incremental eyes " << incremental.eyeCount
                          << "/" << incremental.livingGroups << ", full "
                          << full.eyeCount << "/" << full.livingGroups << "\n";
                std::cerr << boardString(state.board) << "\n";
                const ChainSet evalChains = computeChains(eval);
                const EyeBoardSummary after =
                    summarizeEyes(eval, evalChains, side);
                std::cerr << "  before:";
                for (int c = 0; c < cs.count; ++c) {
                  if (cs.chainColor[c] == '.')
                    continue;
                  std::cerr << " [" << c << " " << cs.chainColor[c] << " n"
                            << cs.members(c).size() << " e"
                            << static_cast<int>(
                                   before.perChain[static_cast<size_t>(c)])
                            << "]";
                }
                std::cerr << "\n  after:";
                for (int c = 0; c < evalChains.count; ++c) {
                  if (evalChains.chainColor[c] == '.')
                    continue;
                  std::cerr << " [" << c << " " << evalChains.chainColor[c]
                            << " n" << evalChains.members(c).size() << " e"
                            << static_cast<int>(
                                   after.perChain[static_cast<size_t>(c)])
                            << "]";
                }
                std::cerr << "\n";
              }
            }
          }
        }
      }

      const Color mover = whoseTurn(state);
      if (mover == Color::Black) {
        const std::vector<std::pair<int, int>> blackMoves =
            getAllValidMoves(state, Color::Black);
        if (blackMoves.empty()) {
          passTurn(state, Color::Black);
        } else {
          const auto [bx, by] = blackMoves[rng() % blackMoves.size()];
          if (!makeMove(state, bx, by, Color::Black))
            passTurn(state, Color::Black);
        }
      } else {
        const double whiteSeed = static_cast<double>(rng() % 30000000);
        MathRandom wmr(rng());
        const Play wp = getMove(state, Color::White, ai, whiteSeed, wmr);
        if (wp.type == PlayType::Pass ||
            !makeMove(state, wp.x, wp.y, Color::White)) {
          passTurn(state, Color::White);
        }
      }
    }
  }

  std::cout << "eyetest: " << checked << " candidate points, " << fastPath
            << " on the incremental path ("
            << (checked > 0 ? 100.0 * static_cast<double>(fastPath) /
                                  static_cast<double>(checked)
                            : 0.0)
            << "%), " << mismatches << " mismatches\n";
  std::cout << "         declined: capture " << bailCapture
            << ", encirclement (existing) " << bailEncircledBase
            << ", encirclement (new) " << bailEncircledNew << ", input "
            << bailInput << "\n";
  return mismatches ? 1 : 0;
}

// ---- tune: genetic search over the per-faction search widths ---------------
//
// beam, whiteChildren and whiteMass interact per faction and per board size,
// and they are the three knobs that decide how much of the tree is explored.
// Tuning them by hand is what the bench GUI is for; this does it automatically.
//
// Evaluation is game-parallel, not search-parallel: every worker plays whole
// games with threads = 1. At a node budget search threads buy no strength and
// only scale ~4.8x on 12 threads, while independent games scale with the core
// count and stay reproducible per seed because no state is shared between them.
//
// Every individual in a generation plays the same seed set (common random
// numbers), so the differences between genomes are not confused with
// differences between openings. The winner is then re-measured on held-back
// seeds, because 30 games cannot separate two genomes that are a couple of
// points apart.

struct TuneGenome {
  int beam = 12;
  int whiteChildren = 6;
  double whiteMass = 0.9;
};

struct TuneTally {
  int finished = 0;
  int wins = 0;
  int unfinished = 0;
  double marginSum = 0.0;
  // Wall clock spent searching, and the number of Black moves it bought. The
  // point is one number to compare against the in-game think budget, so a node
  // limit can be chosen from a measurement instead of a guess.
  double msSum = 0.0;
  long moves = 0;
  double winRate() const {
    return finished > 0 ? static_cast<double>(wins) / finished : 0.0;
  }
  double averageMargin() const {
    return finished > 0 ? marginSum / finished : 0.0;
  }
  double msPerMove() const {
    return moves > 0 ? msSum / static_cast<double>(moves) : 0.0;
  }
  // Standard error of the win rate. With 30 games it is ~8 points, which is
  // larger than any effect these knobs produce, so every number the tuner
  // prints carries it.
  double standardError() const {
    if (finished <= 0)
      return 1.0;
    const double p = winRate();
    return std::sqrt(p * (1.0 - p) / static_cast<double>(finished));
  }
};

struct TuneGenomeTally {
  TuneGenome genome;
  TuneTally train;
  TuneTally validation;
};

// The search settings the tuner inherits from the bench form. A genome is only
// meaningful if it was measured with the search that will play with it, so
// these travel with every tuning game instead of sitting at the engine
// defaults. Two things are deliberately absent: the thread count and the root
// scheduler. Tuning games are searched on one worker each (the parallelism is
// over games), and a one-worker search always takes the dynamic scheduler,
// which is deterministic with one worker - so neither could change a tuning
// result; inheriting them would only add load. Since 27 Nov that one-worker
// search budgets per root move exactly as multi-threaded play does (the
// endgame node cap is per root move, not per iteration), so a tuned genome is
// measured under the budget rules it will play with.
struct TuneSearchConfig {
  int endgameEmpties = 6;
  long nodeBudget = 30000;
  int maxDepth = 10;
  bool autoDepth = false;
  bool perMoveBudget = false;
  bool widen = false;
  bool verifyRootReplies = false;
  bool cheats = false;
  double cheatMargin = 0.1;
  int cheatMaxAttempts = 2;
  bool cheatLosingGate = true;
  int sourceFile14Level = 0; // 3 adds a flat +25 points to the cheat chance

  json toJson() const {
    return json{{"endgameEmpties", endgameEmpties},
                {"nodeBudget", nodeBudget},
                {"maxDepth", maxDepth},
                {"autoDepth", autoDepth},
                {"perMoveBudget", perMoveBudget},
                {"widen", widen},
                {"verifyRootReplies", verifyRootReplies},
                {"cheats", cheats},
                {"cheatMargin", cheatMargin},
                {"cheatMaxAttempts", cheatMaxAttempts},
                {"cheatLosingGate", cheatLosingGate},
                {"sourceFile14Level", sourceFile14Level}};
  }
};

// Called from a worker thread after each finished game, with how many of the
// batch are done. Runs while other games of the batch are still playing, so an
// implementation has to serialise its own output.
using TuneGameProgress = std::function<void(long done, long total)>;

int tuneMoveCap(int size) {
  const char *capEnv = std::getenv("IPVGO_MOVECAP");
  return capEnv != nullptr ? std::max(1, std::atoi(capEnv)) : size * size * 4;
}

// One complete self-play game with this genome. Returns whether the game
// actually ended; a game that hits the move cap is reported as unfinished
// rather than scored, because a position cut off mid-play is not a result.
TuneTally tunePlayGame(int size, Opponent ai, const TuneGenome &genome,
                       long nodeLimit, uint64_t seed, bool carry,
                       const TuneSearchConfig &search) {
  std::mt19937_64 rng(seed != 0 ? seed : 1);
  const double clockMs = static_cast<double>(rng() % 30000000u);
  MathRandom mathRng(rng());
  GameState state = newBoardState(size, ai, true, clockMs, mathRng);

  ExploitConfig cfg;
  cfg.beam = genome.beam;
  cfg.whiteChildren = genome.whiteChildren;
  cfg.whiteMass = genome.whiteMass;
  cfg.nodeLimit = nodeLimit;
  cfg.endgameEmpties = search.endgameEmpties;
  cfg.nodeBudget = search.nodeBudget;
  cfg.maxDepth = search.maxDepth;
  cfg.autoDepth = search.autoDepth;
  cfg.perMoveBudget = search.perMoveBudget;
  cfg.widen = search.widen;
  cfg.verifyRootReplies = search.verifyRootReplies;
  cfg.cheatsEnabled = search.cheats;
  cfg.cheatMargin = search.cheatMargin;
  cfg.cheatMaxAttempts = search.cheatMaxAttempts;
  cfg.cheatOnlyWhenLosing = search.cheatLosingGate;
  cfg.sourceFile14Level = search.sourceFile14Level;
  // One worker per game: the tuning runner gets its parallelism from playing
  // several games at once, and a single-worker search is both the repeatable
  // case and the one where the per-move node budget is shared between the root
  // moves exactly as in play. A one-worker search always takes the dynamic
  // scheduler (deterministic with one worker), so `deterministic` is set for
  // clarity rather than to choose a path.
  cfg.threads = 1;
  cfg.deterministic = true;
  ipvgo::search::SearchSession session;

  double tallyMs = 0.0;
  long tallyMoves = 0;
  bool ejected = false;
  const int cap = tuneMoveCap(size);
  for (int m = 0; m < cap && !state.gameOver; ++m) {
    if (whoseTurn(state) != Color::Black)
      break;
    session.noteRequest(static_cast<size_t>(state.previousBoards.size()));
    const auto searchStart = std::chrono::steady_clock::now();
    const ipvgo::search::ExploitResult r = ipvgo::search::runExploiter(
        state, cfg, nullptr, carry ? &session : nullptr);
    tallyMs += std::chrono::duration<double, std::milli>(
                   std::chrono::steady_clock::now() - searchStart)
                   .count();
    ++tallyMoves;
    // A cheat the search preferred replaces the normal move for this turn. The
    // search values it as an expectation; here it is rolled once, like the game
    // does.
    bool cheated = false;
    if (search.cheats && r.cheatPreferred && r.cheat.kind != 0) {
      ipvgo::game::CheatType type = ipvgo::game::CheatType::RemoveRouter;
      switch (static_cast<ipvgo::search::CheatKind>(r.cheat.kind)) {
      case ipvgo::search::CheatKind::PlayTwoMoves:
        type = ipvgo::game::CheatType::PlayTwoMoves;
        break;
      case ipvgo::search::CheatKind::DestroyNode:
        type = ipvgo::game::CheatType::DestroyNode;
        break;
      case ipvgo::search::CheatKind::RepairOfflineNode:
        type = ipvgo::game::CheatType::RepairOfflineNode;
        break;
      default:
        break;
      }
      std::vector<std::pair<int, int>> points{{r.cheat.x1, r.cheat.y1}};
      if (type == ipvgo::game::CheatType::PlayTwoMoves)
        points.emplace_back(r.cheat.x2, r.cheat.y2);
      ipvgo::game::CheatParams params;
      const auto outcome = ipvgo::game::applyCheat(
          state, Color::Black, type, points,
          static_cast<double>(rng() % 1000000u) / 1000000.0,
          static_cast<double>(rng() % 1000000u) / 1000000.0, params);
      cheated = outcome != ipvgo::game::CheatResult::InvalidTarget;
      if (outcome == ipvgo::game::CheatResult::Ejected) {
        // Ejection ends the game as a loss whatever the board says.
        state.gameOver = true;
        ejected = true;
      }
    }
    if (cheated) {
      // The board already holds the outcome: the effect, a skipped turn, or the
      // end.
    } else if (r.bestAction == ipvgo::search::passAction(size)) {
      passTurn(state, Color::Black);
    } else if (!makeMove(state, r.bestAction / size, r.bestAction % size,
                         Color::Black)) {
      passTurn(state, Color::Black);
    }
    if (state.gameOver)
      break;
    const Play white = getMove(state, Color::White, ai,
                               static_cast<double>(rng() % 30000000u), mathRng);
    if (white.type == PlayType::Pass)
      passTurn(state, Color::White);
    else if (!makeMove(state, white.x, white.y, Color::White))
      passTurn(state, Color::White);
  }

  TuneTally tally;
  tally.msSum = tallyMs;
  tally.moves = tallyMoves;
  const Score score = getScore(state);
  if (!state.gameOver) {
    tally.unfinished = 1;
    return tally;
  }
  tally.finished = 1;
  tally.wins = !ejected && blackWins(score) ? 1 : 0;
  tally.marginSum = score.blackSum - score.whiteSum;
  return tally;
}

// Plays every (genome, seed) pair across `threads` workers, then sums per
// genome in seed order so the totals do not depend on how the work was
// interleaved. Rolling reference for choosing a node limit: how long a move
// actually took over the last few games. Reset per tuning run so a long-ago
// setting cannot skew it.
std::mutex gTuneTimingMutex;
std::deque<std::pair<double, long>>
    gTuneRecentGames; // (search ms, Black moves) per game

void tuneResetTiming() {
  std::lock_guard<std::mutex> lock(gTuneTimingMutex);
  gTuneRecentGames.clear();
}

void tuneRecordTiming(double ms, long moves) {
  std::lock_guard<std::mutex> lock(gTuneTimingMutex);
  gTuneRecentGames.emplace_back(ms, moves);
  while (gTuneRecentGames.size() > 100)
    gTuneRecentGames.pop_front();
}

// Average search time per Black move over the window, plus how many games it
// covers.
std::pair<double, size_t> tuneTiming() {
  std::lock_guard<std::mutex> lock(gTuneTimingMutex);
  double ms = 0.0;
  long moves = 0;
  for (const auto &[gameMs, gameMoves] : gTuneRecentGames) {
    ms += gameMs;
    moves += gameMoves;
  }
  return {moves > 0 ? ms / static_cast<double>(moves) : 0.0,
          gTuneRecentGames.size()};
}

std::vector<TuneTally> tuneEvaluate(const std::vector<TuneGenome> &genomes,
                                    const std::vector<uint64_t> &seeds,
                                    int size, Opponent ai, long nodeLimit,
                                    unsigned threads, bool carry,
                                    const TuneSearchConfig &search,
                                    const TuneGameProgress &onGame = {}) {
  std::vector<TuneTally> tallies(genomes.size());
  std::vector<TuneTally> results(genomes.size() * seeds.size());
  std::atomic<size_t> next{0};
  std::atomic<long> played{0};
  const size_t jobs = results.size();
  const unsigned workers = std::max(
      1u, std::min<unsigned>(threads,
                             static_cast<unsigned>(std::max<size_t>(jobs, 1))));

  auto run = [&]() {
    for (;;) {
      const size_t job = next.fetch_add(1, std::memory_order_relaxed);
      if (job >= jobs)
        break;
      results[job] =
          tunePlayGame(size, ai, genomes[job / seeds.size()], nodeLimit,
                       seeds[job % seeds.size()], carry, search);
      if (onGame)
        onGame(played.fetch_add(1, std::memory_order_relaxed) + 1,
               static_cast<long>(jobs));
    }
  };
  if (workers <= 1) {
    run();
  } else {
    std::vector<std::thread> pool;
    pool.reserve(workers);
    for (unsigned t = 0; t < workers; ++t)
      pool.emplace_back(run);
    for (std::thread &thread : pool)
      thread.join();
  }

  for (size_t g = 0; g < genomes.size(); ++g) {
    TuneTally total;
    for (size_t s = 0; s < seeds.size(); ++s) {
      const TuneTally &one = results[g * seeds.size() + s];
      total.finished += one.finished;
      total.wins += one.wins;
      total.unfinished += one.unfinished;
      total.marginSum += one.marginSum;
      total.msSum += one.msSum;
      total.moves += one.moves;
    }
    tallies[g] = total;
  }
  // Recorded in job order after the join, so the window is the same regardless
  // of the order the workers finished in.
  for (const TuneTally &one : results)
    tuneRecordTiming(one.msSum, one.moves);
  return tallies;
}

// The search box. Emitted in the result so the GUI shows these numbers instead
// of hard-coding a second copy of them.
constexpr int kTuneBeamMin = 2;
constexpr int kTuneBeamMax = 24;
constexpr int kTuneChildrenMin = 1;
constexpr int kTuneChildrenMax = 16;
constexpr double kTuneMassMin = 0.05;
constexpr double kTuneMassMax = 1.0;

// The search box. Defaults are the shipped limits, but the caller can narrow
// them: once a faction's optimum sits at the low end of a gene, searching the
// rest of the range only spends games on values that are already known to be
// worse.
struct TuneBounds {
  int beamMin = kTuneBeamMin;
  int beamMax = kTuneBeamMax;
  int childrenMin = kTuneChildrenMin;
  int childrenMax = kTuneChildrenMax;
  double massMin = kTuneMassMin;
  double massMax = kTuneMassMax;
  // Mass moves in 0.01 steps, so a range is a whole number of steps.
  int massSteps() const {
    return std::max(0,
                    static_cast<int>(std::lround((massMax - massMin) / 0.01)));
  }
  json toJson() const {
    return json{{"beam", json::array({beamMin, beamMax})},
                {"whiteChildren", json::array({childrenMin, childrenMax})},
                {"whiteMass", json::array({massMin, massMax})}};
  }
};

TuneGenome clampGenome(TuneGenome g, const TuneBounds &bounds) {
  g.beam = std::clamp(g.beam, bounds.beamMin, bounds.beamMax);
  g.whiteChildren =
      std::clamp(g.whiteChildren, bounds.childrenMin, bounds.childrenMax);
  g.whiteMass = std::clamp(g.whiteMass, bounds.massMin, bounds.massMax);
  return g;
}

// Uniform draws stay inside the caller's box rather than the shipped one.
int tuneRandInt(std::mt19937_64 &rng, int lo, int hi) {
  const int span = std::max(1, hi - lo + 1);
  return lo + static_cast<int>(rng() % static_cast<uint64_t>(span));
}

double tuneRandMass(std::mt19937_64 &rng, const TuneBounds &bounds) {
  const int steps = bounds.massSteps();
  return bounds.massMin +
         0.01 * static_cast<double>(rng() % static_cast<uint64_t>(steps + 1));
}

json genomeJson(const TuneGenome &g) {
  return json{{"beam", g.beam},
              {"whiteChildren", g.whiteChildren},
              {"whiteMass", g.whiteMass}};
}

// Two genomes are the same candidate when all three genes match. A duplicate is
// expensive here in a way it would not be in a GA with stochastic fitness:
// every genome in a generation plays the *same* training seeds, so an identical
// genome re-measures the same games and returns exactly the same number. It
// costs a full evaluation and tells the search nothing.
bool tuneSameGenome(const TuneGenome &a, const TuneGenome &b) {
  return a.beam == b.beam && a.whiteChildren == b.whiteChildren &&
         std::fabs(a.whiteMass - b.whiteMass) < 1e-9;
}

bool tuneContainsGenome(const std::vector<TuneGenome> &genomes,
                        const TuneGenome &candidate) {
  for (const TuneGenome &genome : genomes) {
    if (tuneSameGenome(genome, candidate))
      return true;
  }
  return false;
}

int runTune(const std::string &faction, int generations, int populationSize,
            int gamesPerGenome, long nodeLimit, int size, unsigned threads,
            uint64_t seedBase, bool emitJson, bool haveSeed,
            TuneGenome seedGenome, const TuneBounds &bounds, bool carry,
            const TuneSearchConfig &search) {
  const Opponent ai = parseOpponent(faction).value_or(Opponent::Netburners);
  std::mt19937_64 rng(seedBase != 0 ? seedBase : 1);
  tuneResetTiming();

  // Training seeds are shared by every individual, so two genomes are compared
  // on the same openings. Validation seeds are never used during the search.
  std::vector<uint64_t> trainSeeds;
  for (int i = 0; i < gamesPerGenome; ++i)
    trainSeeds.push_back(rng());
  std::vector<uint64_t> validationSeeds;
  for (int i = 0; i < std::max(gamesPerGenome * 3, 60); ++i)
    validationSeeds.push_back(rng());

  // Progress: one line per finished game, so the caller can show how far into
  // the faction it is and extrapolate an ETA instead of waiting for the next
  // generation. `gamesPlanned` is an upper bound - reusing a measured genome
  // skips games, and the held-back pass adds two more - so the estimate only
  // ever gets more accurate as a run proceeds.
  const auto runStart = std::chrono::steady_clock::now();
  const long plannedGames =
      static_cast<long>(generations) * populationSize * gamesPerGenome +
      2L * static_cast<long>(validationSeeds.size());
  std::mutex progressMutex;
  std::atomic<long> gamesPlayed{0};
  // Workers call this concurrently, so the line is written under a lock and in
  // one go.
  auto reportGame = [&](const char *phase, int gen, long batchDone,
                        long batchTotal, long seedsPerGenome,
                        int genomesInBatch) {
    const long gamesDone = gamesPlayed.fetch_add(1) + 1;
    if (!emitJson)
      return;
    const auto elapsed =
        static_cast<long>(std::chrono::duration<double, std::milli>(
                              std::chrono::steady_clock::now() - runStart)
                              .count());
    std::lock_guard<std::mutex> lock(progressMutex);
    std::cout << json{{"type", "progress"},
                      {"phase", phase},
                      {"faction", faction},
                      {"gen", gen},
                      {"generations", generations},
                      {"gamesDone", batchDone},
                      {"games", batchTotal},
                      {"genomesDone",
                       seedsPerGenome > 0 ? batchDone / seedsPerGenome : 0L},
                      {"genomes", genomesInBatch},
                      {"gamesPlayed", gamesDone},
                      {"gamesPlanned", plannedGames},
                      {"elapsedMs", elapsed}}
                     .dump()
              << "\n";
    std::cout.flush();
  };

  std::vector<TuneGenome> population;
  population.reserve(static_cast<size_t>(populationSize));
  if (haveSeed) {
    // Resuming: the best genome found so far is kept as an individual rather
    // than being re-derived, and the rest of the generation is bred around it,
    // so a stop/start cycle continues from the best values instead of starting
    // over.
    population.push_back(seedGenome);
    int guard = 0;
    while (static_cast<int>(population.size()) < populationSize &&
           guard < populationSize * 400) {
      ++guard;
      TuneGenome g = seedGenome;
      g.beam += static_cast<int>(rng() % 9u) - 4;
      g.whiteChildren += static_cast<int>(rng() % 5u) - 2;
      g.whiteMass += 0.01 * (static_cast<double>(rng() % 41u) - 20.0);
      g = clampGenome(g, bounds);
      if (!tuneContainsGenome(population, g))
        population.push_back(g);
    }
    // Clamping near an edge can collapse the mutations; fill the rest from
    // anywhere.
    while (static_cast<int>(population.size()) < populationSize) {
      TuneGenome g;
      g.beam = tuneRandInt(rng, bounds.beamMin, bounds.beamMax);
      g.whiteChildren =
          tuneRandInt(rng, bounds.childrenMin, bounds.childrenMax);
      g.whiteMass = tuneRandMass(rng, bounds);
      if (!tuneContainsGenome(population, g))
        population.push_back(g);
    }
  } else {
    // The shipped defaults compete so a run always has the status quo to beat,
    // but only when they are inside the caller's box: if the box excludes them
    // they are not candidates, and injecting them would let the search report a
    // leader the caller asked not to consider.
    const TuneGenome shipped{};
    if (shipped.beam >= bounds.beamMin && shipped.beam <= bounds.beamMax &&
        shipped.whiteChildren >= bounds.childrenMin &&
        shipped.whiteChildren <= bounds.childrenMax &&
        shipped.whiteMass >= bounds.massMin - 1e-9 &&
        shipped.whiteMass <= bounds.massMax + 1e-9) {
      population.push_back(shipped);
    }
    int guard = 0;
    while (static_cast<int>(population.size()) < populationSize &&
           guard < populationSize * 400) {
      ++guard;
      TuneGenome g;
      g.beam = tuneRandInt(rng, bounds.beamMin, bounds.beamMax);
      g.whiteChildren =
          tuneRandInt(rng, bounds.childrenMin, bounds.childrenMax);
      g.whiteMass = tuneRandMass(rng, bounds);
      if (!tuneContainsGenome(population, g))
        population.push_back(g);
    }
  }

  // When resuming, the stored genome is the incumbent: the search has to beat
  // it before anything replaces it, so a resumed run never reports a
  // regression.
  TuneGenome bestOverall = haveSeed ? seedGenome : TuneGenome{};
  TuneTally bestOverallTally;
  double bestFitness = -1.0;

  // Fitness is a pure function of the genome within a run: the training seeds
  // are drawn once above, the search is bounded by nodes rather than by wall
  // clock, and the tuner pins threads to 1. So a genome that appeared in an
  // earlier generation has already been measured exactly - replaying it is pure
  // waste, and elitism alone guarantees at least one such genome every
  // generation once the search converges. Keying on the three genes also keeps
  // the GA's own random stream untouched, so the sequence of populations is
  // identical to an uncached run: same answer, less work.
  auto genomeKey = [](const TuneGenome &g) {
    return std::make_tuple(g.beam, g.whiteChildren,
                           static_cast<int>(std::lround(g.whiteMass * 100.0)));
  };
  // Escape hatch for verifying that reuse changes nothing: with this set, every
  // generation measures its whole population again, exactly as before.
  const bool reuseMeasured = std::getenv("IPVGO_TUNE_NOCACHE") == nullptr;
  std::map<std::tuple<int, int, int>, TuneTally> measured;
  long cachedEvaluations = 0;
  long playedEvaluations = 0;

  for (int gen = 0; gen < generations; ++gen) {
    // Measure only the genomes this run has not seen before.
    std::vector<TuneGenome> unseenGenomes;
    std::vector<size_t> unseenAt;
    if (!reuseMeasured)
      measured.clear();
    for (size_t i = 0; i < population.size(); ++i) {
      if (measured.find(genomeKey(population[i])) != measured.end())
        continue;
      unseenGenomes.push_back(population[i]);
      unseenAt.push_back(i);
    }
    if (!unseenGenomes.empty()) {
      const std::vector<TuneTally> fresh =
          tuneEvaluate(unseenGenomes, trainSeeds, size, ai, nodeLimit, threads,
                       carry, search, [&](long done, long total) {
                         reportGame("generation", gen + 1, done, total,
                                    static_cast<long>(trainSeeds.size()),
                                    static_cast<int>(unseenGenomes.size()));
                       });
      for (size_t j = 0; j < fresh.size(); ++j)
        measured[genomeKey(unseenGenomes[j])] = fresh[j];
    }
    playedEvaluations += static_cast<long>(unseenGenomes.size());
    cachedEvaluations +=
        static_cast<long>(population.size() - unseenGenomes.size());

    std::vector<TuneTally> tallies(population.size());
    for (size_t i = 0; i < population.size(); ++i)
      tallies[i] = measured.at(genomeKey(population[i]));
    std::vector<int> order(population.size());
    for (size_t i = 0; i < order.size(); ++i)
      order[i] = static_cast<int>(i);
    std::stable_sort(order.begin(), order.end(), [&](int a, int b) {
      const double wa = tallies[a].winRate();
      const double wb = tallies[b].winRate();
      if (wa != wb)
        return wa > wb;
      return tallies[a].averageMargin() > tallies[b].averageMargin();
    });
    if (tallies[order[0]].winRate() > bestFitness) {
      bestFitness = tallies[order[0]].winRate();
      bestOverall = population[order[0]];
      bestOverallTally = tallies[order[0]];
    }

    if (emitJson) {
      json rows = json::array();
      for (size_t i = 0; i < order.size(); ++i) {
        const int idx = order[i];
        rows.push_back(json{{"rank", static_cast<int>(i) + 1},
                            {"genome", genomeJson(population[idx])},
                            {"winRate", tallies[idx].winRate()},
                            {"se", tallies[idx].standardError()},
                            {"avgMargin", tallies[idx].averageMargin()},
                            {"finished", tallies[idx].finished},
                            {"unfinished", tallies[idx].unfinished}});
      }
      std::cout << json{{"type", "generation"},
                        {"gen", gen + 1},
                        {"generations", generations},
                        {"faction", faction},
                        {"cached", static_cast<long>(population.size() -
                                                     unseenGenomes.size())},
                        {"msPerMove", tuneTiming().first},
                        {"recentGames", tuneTiming().second},
                        {"ranges", bounds.toJson()},
                        {"rows", rows}}
                       .dump()
                << "\n";
      std::cout.flush();
    } else {
      std::printf("gen %d/%d  best %5.1f%% (beam %d, replies %d, mass %.2f)  "
                  "margin %+5.1f  [%zu reused]\n",
                  gen + 1, generations, 100.0 * tallies[order[0]].winRate(),
                  population[order[0]].beam, population[order[0]].whiteChildren,
                  population[order[0]].whiteMass,
                  tallies[order[0]].averageMargin(),
                  population.size() - unseenGenomes.size());
      std::fflush(stdout);
    }

    // Next generation: keep the best, then tournament-select parents and breed.
    // The runner-up is kept too, but only if it is a different candidate.
    std::vector<TuneGenome> next;
    next.reserve(population.size());
    next.push_back(population[order[0]]);
    if (order.size() > 1 &&
        !tuneSameGenome(population[order[0]], population[order[1]])) {
      next.push_back(population[order[1]]);
    }
    auto pick = [&]() {
      const int a = static_cast<int>(rng() % order.size());
      const int b = static_cast<int>(rng() % order.size());
      return population[tallies[order[a]].winRate() >=
                                tallies[order[b]].winRate()
                            ? order[a]
                            : order[b]];
    };
    auto breed = [&]() {
      const TuneGenome pa = pick();
      const TuneGenome pb = pick();
      TuneGenome child;
      child.beam = (rng() & 1u) ? pa.beam : pb.beam;
      child.whiteChildren = (rng() & 1u) ? pa.whiteChildren : pb.whiteChildren;
      child.whiteMass = (rng() & 1u) ? pa.whiteMass : pb.whiteMass;
      if (rng() % 100u < 40u)
        child.beam += static_cast<int>(rng() % 7u) - 3;
      if (rng() % 100u < 40u)
        child.whiteChildren += static_cast<int>(rng() % 5u) - 2;
      if (rng() % 100u < 40u)
        child.whiteMass += 0.01 * (static_cast<double>(rng() % 31u) - 15.0);
      return clampGenome(child, bounds);
    };
    while (next.size() < population.size()) {
      TuneGenome child;
      bool unique = false;
      // Uniform crossover of three genes with a 40% mutation rate per gene
      // produces a copy of a parent 22% of the time; retrying is far cheaper
      // than evaluating it.
      for (int attempt = 0; attempt < 24 && !unique; ++attempt) {
        child = breed();
        unique = !tuneContainsGenome(next, child);
      }
      // Converged: force one gene to a fresh value rather than accept a
      // duplicate.
      for (int attempt = 0; attempt < 200 && !unique; ++attempt) {
        TuneGenome g = child;
        switch (rng() % 3u) {
        case 0:
          g.beam = tuneRandInt(rng, bounds.beamMin, bounds.beamMax);
          break;
        case 1:
          g.whiteChildren =
              tuneRandInt(rng, bounds.childrenMin, bounds.childrenMax);
          break;
        default:
          g.whiteMass = tuneRandMass(rng, bounds);
          break;
        }
        g = clampGenome(g, bounds);
        if (!tuneContainsGenome(next, g)) {
          child = g;
          unique = true;
        }
      }
      next.push_back(child);
    }
    population = std::move(next);
  }

  // Re-measure the winner and the shipped defaults on the held-back seeds.
  std::vector<TuneGenome> finalists = {bestOverall, TuneGenome{}};
  const std::vector<TuneTally> finalTallies =
      tuneEvaluate(finalists, validationSeeds, size, ai, nodeLimit, threads,
                   carry, search, [&](long done, long total) {
                     reportGame("validation", generations + 1, done, total,
                                static_cast<long>(validationSeeds.size()),
                                static_cast<int>(finalists.size()));
                   });

  if (emitJson) {
    std::cout << json{{"type", "done"},
                      {"faction", faction},
                      {"size", size},
                      {"nodeLimit", nodeLimit},
                      {"threads", threads},
                      {"carry", carry},
                      {"search", search.toJson()},
                      {"cachedEvaluations", cachedEvaluations},
                      {"playedEvaluations", playedEvaluations},
                      {"msPerMove", tuneTiming().first},
                      {"recentGames", tuneTiming().second},
                      {"ranges", bounds.toJson()},
                      {"train",
                       json{{"genome", genomeJson(bestOverall)},
                            {"winRate", bestOverallTally.winRate()},
                            {"avgMargin", bestOverallTally.averageMargin()},
                            {"finished", bestOverallTally.finished},
                            {"unfinished", bestOverallTally.unfinished}}},
                      {"validation",
                       json::array(
                           {json{{"label", "tuned"},
                                 {"genome", genomeJson(bestOverall)},
                                 {"winRate", finalTallies[0].winRate()},
                                 {"se", finalTallies[0].standardError()},
                                 {"avgMargin", finalTallies[0].averageMargin()},
                                 {"finished", finalTallies[0].finished},
                                 {"unfinished", finalTallies[0].unfinished}},
                            json{{"label", "default"},
                                 {"genome", genomeJson(TuneGenome{})},
                                 {"winRate", finalTallies[1].winRate()},
                                 {"se", finalTallies[1].standardError()},
                                 {"avgMargin", finalTallies[1].averageMargin()},
                                 {"finished", finalTallies[1].finished},
                                 {"unfinished", finalTallies[1].unfinished}}})}}
                     .dump()
              << "\n";
  } else {
    std::printf("\nvalidated on %zu held-back seeds:\n",
                validationSeeds.size());
    std::printf("  reference %.3f ms per Black move over the last %zu games\n",
                tuneTiming().first, tuneTiming().second);
    std::printf("  tuned   beam %2d  replies %2d  mass %.2f   %5.1f%% +-%.1f  "
                "margin %+5.1f\n",
                bestOverall.beam, bestOverall.whiteChildren,
                bestOverall.whiteMass, 100.0 * finalTallies[0].winRate(),
                100.0 * finalTallies[0].standardError(),
                finalTallies[0].averageMargin());
    std::printf("  default beam %2d  replies %2d  mass %.2f   %5.1f%% +-%.1f  "
                "margin %+5.1f\n",
                TuneGenome{}.beam, TuneGenome{}.whiteChildren,
                TuneGenome{}.whiteMass, 100.0 * finalTallies[1].winRate(),
                100.0 * finalTallies[1].standardError(),
                finalTallies[1].averageMargin());
  }
  std::cout.flush();
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    std::cerr
        << "usage: ipvgo_game "
           "<selftest|fuzz|parity|seedcheck|aimove|mcgsmove|mcgsplay|"
           "exploitmove|exploitplay|"
           "playoutmove|playoutplay|baselineplay|refparity|profileworkload|"
           "prof|serve|policycheck|optbench|gen|tune> ...\n";
    return 2;
  }
  const std::string cmd = argv[1];

  if (cmd == "selftest")
    return runSelftest();
  if (cmd == "safety" && argc >= 3)
    return runSafety(argv[2]);
  if (cmd == "replies" && argc >= 3)
    return runReplies(argv[2]);
  if (cmd == "fuzz")
    return runFuzz(argc >= 3 ? std::stoi(argv[2]) : 200,
                   argc >= 4 ? std::stoull(argv[3]) : 1u);
  if (cmd == "eyetest")
    return runEyeTest(argc >= 3 ? std::stoi(argv[2]) : 8,
                      argc >= 4 ? std::stoull(argv[3]) : 1u);
  if (cmd == "seedcheck")
    return runSeedCheck(argc >= 3 ? std::stoi(argv[2]) : 20,
                        argc >= 4 ? std::stoull(argv[3]) : 1u);
  if (cmd == "parity" && argc >= 3)
    return runParity(argv[2]);
  if (cmd == "aimove" && argc >= 3)
    return runAiMove(argv[2], argc >= 4 ? argv[3] : "");
  if (cmd == "mcgsmove" && argc >= 3)
    return runMcgsMove(argv[2], argc >= 4 ? argv[3] : "");
  if (cmd == "mcgsplay" && argc >= 6) {
    const int size = std::stoi(argv[3]);
    const int games = std::stoi(argv[4]);
    const int playouts = std::stoi(argv[5]);
    const uint64_t seed = argc >= 7 ? std::stoull(argv[6]) : 0u;
    return runMcgsPlay(argv[2], size, games, playouts, seed);
  }
  if (cmd == "exploitmove" && argc >= 3)
    return runExploitMove(argv[2], argc >= 4 ? argv[3] : "");
  if (cmd == "playoutmove" && argc >= 3)
    return runPlayoutMove(argv[2], argc >= 4 ? argv[3] : "");
  if (cmd == "refparity" && argc >= 3)
    return runRefParity(argv[2]);
  if (cmd == "prof")
    return runProfiler(argc - 1, argv + 1);
  if (cmd == "serve")
    return runEngineServer();
  if (cmd == "profileworkload") {
    const int games = argc >= 3 ? std::stoi(argv[2]) : 25;
    const uint64_t seed = argc >= 4 ? std::stoull(argv[3]) : 1u;
    if (games < 1) {
      std::cerr << "profileworkload: games must be positive\n";
      return 2;
    }
    return runExploitPlay("Illuminati", 9, games, 2, seed, false, 0, 0, 5000,
                          true);
  }
  if (cmd == "tune" && argc >= 3) {
    // tune <faction> [generations] [population] [gamesPerGenome] [nodeLimit]
    // [size] [gamesInFlight] [seed] [json]
    //      [resumeBeam resumeChildren resumeMass] [rangeJson] [carry|nocarry]
    //      [searchJson]
    const std::string faction = argv[2];
    const int generations = argc >= 4 ? std::stoi(argv[3]) : 8;
    const int population = argc >= 5 ? std::stoi(argv[4]) : 10;
    const int games = argc >= 6 ? std::stoi(argv[5]) : 30;
    const long nodeLimit = argc >= 7 ? std::stol(argv[6]) : 1000;
    const int size = argc >= 8 ? std::stoi(argv[7]) : 5;
    const unsigned threads =
        argc >= 9 ? static_cast<unsigned>(std::max(1, std::stoi(argv[8])))
                  : std::max(1u, std::thread::hardware_concurrency());
    const uint64_t seed = argc >= 10 ? std::stoull(argv[9]) : 1u;
    const bool emitJson = argc < 11 || std::string(argv[10]) == "json";
    // Optional arguments, in a fixed order so the caller can supply ranges
    // without a resume point: `0 0 0` means "no resume", then an optional range
    // JSON.
    bool haveSeed = false;
    TuneBounds bounds;
    TuneGenome seedGenome;
    if (argc >= 14) {
      const int resumeBeam = std::stoi(argv[11]);
      const int resumeChildren = std::stoi(argv[12]);
      const double resumeMass = std::stod(argv[13]);
      if (resumeBeam > 0 && resumeChildren > 0 && resumeMass > 0.0) {
        haveSeed = true;
        seedGenome = clampGenome(
            TuneGenome{resumeBeam, resumeChildren, resumeMass}, bounds);
      }
    }
    // Optional search box, as JSON:
    // {"beam":[2,10],"whiteChildren":[1,16],"whiteMass":[0.05,1]}
    if (argc >= 15) {
      try {
        const json box = json::parse(argv[14]);
        const auto span = [&](const char *key, const double fallbackLo,
                              const double fallbackHi) {
          std::pair<double, double> out{fallbackLo, fallbackHi};
          if (box.contains(key) && box.at(key).is_array() &&
              box.at(key).size() == 2) {
            out.first = box.at(key).at(0).get<double>();
            out.second = box.at(key).at(1).get<double>();
          }
          if (out.first > out.second)
            std::swap(out.first, out.second);
          return out;
        };
        const auto beam = span("beam", kTuneBeamMin, kTuneBeamMax);
        const auto children =
            span("whiteChildren", kTuneChildrenMin, kTuneChildrenMax);
        const auto mass = span("whiteMass", kTuneMassMin, kTuneMassMax);
        bounds.beamMin =
            std::clamp(static_cast<int>(std::lround(beam.first)), 1, 64);
        bounds.beamMax = std::clamp(static_cast<int>(std::lround(beam.second)),
                                    bounds.beamMin, 64);
        bounds.childrenMin =
            std::clamp(static_cast<int>(std::lround(children.first)), 1, 64);
        bounds.childrenMax =
            std::clamp(static_cast<int>(std::lround(children.second)),
                       bounds.childrenMin, 64);
        bounds.massMin = std::clamp(mass.first, 0.01, 1.0);
        bounds.massMax = std::clamp(mass.second, bounds.massMin, 1.0);
      } catch (const std::exception &err) {
        std::cerr << "tune: bad range JSON: " << err.what() << "\n";
        return 2;
      }
    }
    // Optional argv[15]: "carry" or "nocarry". Carry memo is on by default
    // because it only ever reuses exact results, but it must be switchable so
    // the two can be compared.
    bool carry = true;
    if (argc >= 16)
      carry = std::string(argv[15]) != "nocarry";
    // Optional argv[16]: the search settings inherited from the bench form, as
    // JSON:
    // {"endgameEmpties":6,"nodeBudget":30000,"maxDepth":10,
    //  "autoDepth":false,"perMoveBudget":false,"widen":false}
    // Unknown keys are ignored, so a caller that also sends a thread count or
    // the root scheduler gets the single-threaded search every tuning game uses
    // anyway.
    TuneSearchConfig search;
    if (argc >= 17) {
      try {
        const json raw = json::parse(argv[16]);
        const auto asInt = [&](const char *key, int fallback) {
          return raw.contains(key) && raw.at(key).is_number()
                     ? raw.at(key).get<int>()
                     : fallback;
        };
        const auto asBool = [&](const char *key, bool fallback) {
          return raw.contains(key) && raw.at(key).is_boolean()
                     ? raw.at(key).get<bool>()
                     : fallback;
        };
        search.endgameEmpties =
            std::clamp(asInt("endgameEmpties", search.endgameEmpties), 0, 20);
        search.nodeBudget =
            std::clamp(static_cast<long>(asInt(
                           "nodeBudget", static_cast<int>(search.nodeBudget))),
                       1000L, 5000000L);
        search.maxDepth = std::clamp(asInt("maxDepth", search.maxDepth), 0, 64);
        search.autoDepth = asBool("autoDepth", search.autoDepth);
        search.perMoveBudget = asBool("perMoveBudget", search.perMoveBudget);
        search.widen = asBool("widen", search.widen);
        search.verifyRootReplies =
            asBool("verifyRootReplies", search.verifyRootReplies);
        search.cheats = asBool("cheats", search.cheats);
        search.sourceFile14Level = std::clamp(
            asInt("sourceFile14Level", search.sourceFile14Level), 0, 3);
        if (raw.contains("cheatMargin") && raw.at("cheatMargin").is_number()) {
          search.cheatMargin =
              std::clamp(raw.at("cheatMargin").get<double>(), 0.0, 1.0);
        }
        search.cheatMaxAttempts = std::clamp(
            asInt("cheatMaxAttempts", search.cheatMaxAttempts), 0, 99);
        search.cheatLosingGate =
            asBool("cheatLosingGate", search.cheatLosingGate);
      } catch (const std::exception &err) {
        std::cerr << "tune: bad search JSON: " << err.what() << "\n";
        return 2;
      }
    }
    if (generations < 1 || population < 2 || games < 1) {
      std::cerr << "tune: generations and games must be positive, population "
                   "at least 2\n";
      return 2;
    }
    return runTune(faction, generations, population, games, nodeLimit, size,
                   threads, seed, emitJson, haveSeed, seedGenome, bounds, carry,
                   search);
  }
  if (cmd == "exploitplay" && argc >= 6) {
    const int size = std::stoi(argv[3]);
    const int games = std::stoi(argv[4]);
    const int depth = std::stoi(argv[5]);
    const uint64_t seed = argc >= 7 ? std::stoull(argv[6]) : 0u;
    const bool fixedWhite = argc >= 8 && std::string(argv[7]) == "fixed";
    const int beam = argc >= 9 ? std::stoi(argv[8]) : 0;
    const int whiteChildren = argc >= 10 ? std::stoi(argv[9]) : 0;
    return runExploitPlay(argv[2], size, games, depth, seed, fixedWhite, beam,
                          whiteChildren);
  }
  if (cmd == "playoutplay" && argc >= 6) {
    const int size = std::stoi(argv[3]);
    const int games = std::stoi(argv[4]);
    const long playouts = std::stol(argv[5]);
    const uint64_t seed = argc >= 7 ? std::stoull(argv[6]) : 1u;
    const int threads = argc >= 8 ? std::stoi(argv[7]) : 1;
    return runPlayoutPlay(argv[2], size, games, playouts, seed, threads, false);
  }
  if (cmd == "baselineplay" && argc >= 6) {
    // The reference playout player, run through the same harness so the two are
    // comparable move for move and game for game.
    const int size = std::stoi(argv[3]);
    const int games = std::stoi(argv[4]);
    const long playouts = std::stol(argv[5]);
    const uint64_t seed = argc >= 7 ? std::stoull(argv[6]) : 1u;
    const int threads = argc >= 8 ? std::stoi(argv[7]) : 1;
    return runPlayoutPlay(argv[2], size, games, playouts, seed, threads, true);
  }
  if (cmd == "bench") {
    BenchOptions options;
    std::vector<std::string> pos;
    for (int i = 2; i < argc; ++i) {
      const std::string arg = argv[i];
      if (arg.rfind("--", 0) != 0) {
        pos.push_back(arg);
        continue;
      }
      const size_t eq = arg.find('=');
      const std::string key =
          arg.substr(2, eq == std::string::npos ? std::string::npos : eq - 2);
      const std::string value =
          eq == std::string::npos ? "" : arg.substr(eq + 1);
      try {
        if (!applyTuningOption(options, key, value)) {
          std::cerr << "bench: unknown option --" << key << "\n";
          return 2;
        }
      } catch (const std::exception &) {
        std::cerr << "bench: bad value for --" << key << "\n";
        return 2;
      }
    }
    if (pos.size() >= 1)
      applyBudget(options, pos[0]);
    if (pos.size() >= 2)
      options.gamesPerFaction = std::stoi(pos[1]);
    if (pos.size() >= 3)
      options.seed = std::stoull(pos[2]);
    if (pos.size() >= 4)
      options.size = std::stoi(pos[3]);
    for (size_t i = 4; i < pos.size(); ++i)
      options.factions.push_back(pos[i]);
    return runExploitBench(options) == 0 ? 0 : 1;
  }
  if (cmd == "benchjson" && argc >= 3) {
    BenchOptions options;
    try {
      const std::string arg = argv[2];
      std::string text = arg;
      if (!arg.empty() && arg.front() != '{') {
        std::ifstream in(arg);
        if (!in) {
          std::cerr << "benchjson: cannot open " << arg << "\n";
          return 2;
        }
        text.assign(std::istreambuf_iterator<char>(in),
                    std::istreambuf_iterator<char>());
      }
      const json config = json::parse(text);
      options.size = config.value("size", 5);
      options.budgetMs = config.value("budgetMs", 200);
      options.iterations = config.value("iterations", 0L);
      if (options.iterations > 0)
        options.budgetMs = 0;
      options.gamesPerFaction = config.value("games", 10);
      options.seed = config.value("seed", static_cast<uint64_t>(1));
      options.depth = config.value("depth", 2);
      options.maxDepth =
          config.value("maxDepth", 10); // 0 asks for the automatic ceiling
      options.autoDepth = config.value("autoDepth", false);
      options.perMoveBudget = config.value("perMoveBudget", false);
      options.widen = config.value("widen", false);
      for (const char *key : {"beam", "whiteChildren", "endgameEmpties",
                              "nodeBudget", "threads"}) {
        if (config.contains(key) && !config.at(key).is_null()) {
          applyTuningOption(options, key, config.at(key).dump());
        }
      }
      options.carry = config.value("carry", false);
      options.dynamicRoot = config.value("dynamicRoot", false);
      options.playoutEngine =
          config.value("engine", std::string("exploit")) == "playout" ||
          config.value("engine", std::string("exploit")) == "playouts";
      // Verify each played move against the whole reply model (first White ply
      // only).
      options.verifyRootReplies = config.value("verifyRootReplies", false);
      // One global switch for cheat moves, plus the player inputs the success
      // roll needs.
      options.cheats = config.value("cheats", false);
      options.cheatMargin = config.value("cheatMargin", 0.1);
      options.cheatMaxAttempts =
          std::clamp(config.value("cheatMaxAttempts", 2), 0, 99);
      options.cheatLosingGate = config.value("cheatLosingGate", true);
      options.crimeSuccessMult = config.value("crimeSuccessMult", 1.0);
      options.sourceFile14Level = config.value("sourceFile14Level", 0);
      // Play this many games at once, each on one search thread (0/1 = one at a
      // time).
      options.gamesInParallel = std::max(0, config.value("parallelGames", 0));
      options.audit = config.value("audit", true);
      if (config.contains("replay")) {
        for (const auto &entry : config.at("replay")) {
          BenchOptions::ReplayGame game;
          game.faction = entry.value("faction", std::string());
          game.game = entry.value("game", 0);
          if (!game.faction.empty() && game.game > 0)
            options.replay.push_back(game);
        }
      }
      if (config.contains("only")) {
        for (const auto &tag : config.at("only"))
          options.only.push_back(tag.get<std::string>());
      }
      if (config.contains("whiteMass") && !config.at("whiteMass").is_null()) {
        applyTuningOption(options, "whiteMass", config.at("whiteMass").dump());
      }
      if (config.contains("factions")) {
        for (const auto &name : config.at("factions"))
          options.factions.push_back(name.get<std::string>());
      }
      if (config.contains("tuningByFaction")) {
        for (const auto &[name, entry] : config.at("tuningByFaction").items()) {
          BenchOptions::FactionTuning tuning;
          tuning.beam = entry.value("beam", 0);
          tuning.whiteChildren = entry.value("whiteChildren", 0);
          tuning.whiteMass = entry.value("whiteMass", 0.0);
          options.tuningByFaction.emplace_back(name, tuning);
        }
      }
    } catch (const std::exception &err) {
      std::cerr << "benchjson: bad config: " << err.what() << "\n";
      return 2;
    }
    return runExploitBenchJson(options) == 0 ? 0 : 1;
  }
  if (cmd == "optbench") {
    OptBenchOptions options;
    for (int i = 2; i < argc; ++i) {
      const std::string arg = argv[i];
      if (arg.rfind("--", 0) != 0) {
        std::cerr << "optbench: unexpected argument " << arg << "\n";
        return 2;
      }
      const size_t eq = arg.find('=');
      const std::string key =
          arg.substr(2, eq == std::string::npos ? std::string::npos : eq - 2);
      const std::string value =
          eq == std::string::npos ? "" : arg.substr(eq + 1);
      try {
        if (key == "positions")
          options.positions = std::stoi(value);
        else if (key == "seconds")
          options.seconds = std::stod(value);
        else if (key == "depth")
          options.depth = std::stoi(value);
        else if (key == "reps")
          options.reps = std::stoi(value);
        else if (key == "seed")
          options.seed = std::stoull(value);
        else if (key == "size")
          options.size = std::stoi(value);
        else if (key == "beam")
          options.beam = std::stoi(value);
        else if (key == "white-children" || key == "whiteChildren")
          options.whiteChildren = std::stoi(value);
        else if (key == "threads")
          options.threads = std::stoi(value);
        else if (key == "factions") {
          std::stringstream ss(value);
          std::string item;
          while (std::getline(ss, item, ',')) {
            if (!item.empty())
              options.factions.push_back(item);
          }
        } else {
          std::cerr << "optbench: unknown option --" << key << "\n";
          return 2;
        }
      } catch (const std::exception &) {
        std::cerr << "optbench: bad value for --" << key << "\n";
        return 2;
      }
    }
    return runOptBench(options);
  }
  if (cmd == "policycheck" && argc >= 4) {
    const int size = std::stoi(argv[3]);
    const int samples = argc >= 5 ? std::stoi(argv[4]) : 2000;
    const uint64_t seed = argc >= 6 ? std::stoull(argv[5]) : 1u;
    return runPolicyCheck(argv[2], size, samples, seed);
  }
  if (cmd == "gen" && argc >= 6) {
    const auto ai = parseOpponent(argv[2]).value_or(Opponent::Netburners);
    const int size = std::stoi(argv[3]);
    const double seedMs = std::stod(argv[4]);
    const uint64_t mathSeed = static_cast<uint64_t>(std::stoll(argv[5]));
    MathRandom mr(mathSeed);
    GameState s = newBoardState(size, ai, true, seedMs, mr);
    printBoard(s.board);
    return 0;
  }

  std::cerr << "unknown command\n";
  return 2;
}
