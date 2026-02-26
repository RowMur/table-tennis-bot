require("dotenv").config();
const { App } = require("@slack/bolt");
const mongoose = require("mongoose");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
});

// MongoDB Connection
mongoose.connect(
  process.env.MONGODB_URL || "mongodb://localhost:27017/table-tennis-bot",
);

// Define Tournament Schema
const tournamentSchema = new mongoose.Schema({
  channelId: {
    type: String,
    required: true,
    unique: true,
    sparse: true,
    index: true,
  },
  name: String,
  format: { type: String, default: "swiss" },
  players: [String],
  matches: [
    {
      player1: String,
      player2: String,
      score1: Number,
      score2: Number,
      winner: String,
    },
  ],
  currentRound: Number,
  totalRounds: Number,
  fixtures: mongoose.Schema.Types.Mixed,
  status: { type: String, enum: ["active", "completed"], default: "active" },
  createdBy: String,
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

// Ensure only one active tournament per channel
tournamentSchema.pre("save", async function () {
  if (this.status === "active" && this.isNew) {
    const existing = await mongoose.model("Tournament").findOne({
      channelId: this.channelId,
      status: "active",
    });
    if (existing) {
      throw new Error(
        `An active tournament already exists in this channel. Delete it with \`/tt delete\` first.`,
      );
    }
  }
  this.updatedAt = Date.now();
});

const Tournament = mongoose.model("Tournament", tournamentSchema);

// In-memory storage for temporary pending results
const pendingResults = {}; // Store pending results awaiting approval

// Database helper functions
async function getTournament(channelId) {
  return await Tournament.findOne({ channelId });
}

async function createTournament(channelId, data) {
  try {
    const tournament = new Tournament({
      channelId,
      ...data,
    });
    await tournament.save();
    return tournament;
  } catch (error) {
    if (error.message.includes("already exists")) {
      throw new Error(
        "An active tournament already exists in this channel. Delete it with `/tt delete` first.",
      );
    }
    throw error;
  }
}

async function updateTournament(channelId, updates) {
  return await Tournament.findOneAndUpdate({ channelId }, updates, {
    new: true,
  });
}

async function deleteTournament(channelId) {
  return await Tournament.deleteOne({ channelId });
}

async function getAllActiveTournaments() {
  return await Tournament.find({ status: "active" });
}

// Helper to extract user ID from mention string
function extractUserId(mention) {
  if (!mention) return null;
  const match = mention.match(/<@([A-Z0-9]+)>/);
  return match ? match[1] : null;
}

// Helper to format player name with mention if available
function formatPlayerMention(playerName) {
  // If already in mention format, return as is
  if (playerName.includes("<@")) {
    return playerName;
  }
  // Otherwise return plain text
  return playerName;
}

// Configuration
const MATCH_TIMEOUT = process.env.MATCH_TIMEOUT
  ? parseInt(process.env.MATCH_TIMEOUT)
  : 14 * 24 * 60 * 60 * 1000; // Default: 14 days
// 30 * 1000; // Default: 30 days

// Helper function to shuffle array (for random seeding)
function shuffleArray(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Check for stale matches and auto-fail them with nil-nil
function checkAndAutoFailStaleMatches(tournament) {
  const now = new Date();
  const staleMatches = [];

  if (!tournament.fixtures || !Array.isArray(tournament.fixtures)) {
    return staleMatches;
  }

  tournament.fixtures.forEach((roundOrMatch) => {
    const matches = Array.isArray(roundOrMatch) ? roundOrMatch : [roundOrMatch];

    matches.forEach((match) => {
      // Only check pending matches with valid createdAt
      if (
        match.status === "pending" &&
        match.createdAt &&
        now - new Date(match.createdAt) > MATCH_TIMEOUT
      ) {
        match.status = "completed";
        match.score1 = 0;
        match.score2 = 0;
        match.winner = null; // Nil-nil, no winner
        staleMatches.push(match);
      }
    });
  });

  return staleMatches;
}

async function postStaleMatchMessage(
  client,
  channelId,
  tournament,
  staleMatches,
) {
  if (staleMatches.length === 0) return;

  const playerMentionIds = new Set();
  staleMatches.forEach((match) => {
    const p1Id = extractUserId(match.player1);
    const p2Id = extractUserId(match.player2);
    if (p1Id) playerMentionIds.add(p1Id);
    if (p2Id) playerMentionIds.add(p2Id);
  });
  const mentionTags = Array.from(playerMentionIds)
    .map((id) => `<@${id}>`)
    .join(" ");

  const matchesText = staleMatches
    .map(
      (match) =>
        `• R${match.round}M${match.matchNumber}: ${formatPlayerMention(match.player1)} vs ${formatPlayerMention(match.player2 || "TBD")} — recorded as 0-0`,
    )
    .join("\n");

  const prefix = mentionTags ? `${mentionTags}\n` : "";

  await client.chat.postMessage({
    channel: channelId,
    text: `${prefix}⏰ *Match Timeout*\n\nThe following matches expired and were recorded as nil-nil (0-0):\n${matchesText}`,
  });
}

async function handleRoundCompletion(client, tournament, channelId) {
  const currentRoundFixtures = tournament.fixtures[tournament.currentRound - 1];
  const roundComplete =
    currentRoundFixtures &&
    currentRoundFixtures.every(
      (m) => m.status === "completed" || m.status === "bye",
    );

  if (!roundComplete) return false;

  if (tournament.currentRound < tournament.totalRounds) {
    tournament.currentRound++;

    // Generate next round
    tournament.fixtures.push(
      generateSwissPairings(tournament, tournament.currentRound),
    );

    // Post round completion message to channel for visibility
    const nextRoundFixtures = tournament.fixtures[tournament.currentRound - 1];
    const matchesText = nextRoundFixtures
      .filter((m) => m.status !== "bye")
      .map(
        (m) =>
          `• R${m.round}M${m.matchNumber}: ${formatPlayerMention(m.player1)} vs ${formatPlayerMention(m.player2 || "TBD")}`,
      )
      .join("\n");

    // Get list of players playing in next round for tagging
    const playersInNextRound = new Set();
    nextRoundFixtures.forEach((m) => {
      const p1Id = extractUserId(m.player1);
      const p2Id = extractUserId(m.player2);
      if (p1Id) playersInNextRound.add(`<@${p1Id}>`);
      if (p2Id) playersInNextRound.add(`<@${p2Id}>`);
    });
    const mentionsText =
      playersInNextRound.size > 0
        ? `${Array.from(playersInNextRound).join(" ")} `
        : "";

    await client.chat.postMessage({
      channel: channelId,
      text: `${mentionsText}🎯 *Round ${tournament.currentRound - 1} Complete!*\n\n📊 *Current Standings:*\n${formatStandings(tournament)}\n\n*Next Matches - Round ${tournament.currentRound}:*\n${matchesText}\n\nLog results with \`/tt result R${tournament.currentRound}M1 11-9\``,
    });
  } else {
    tournament.status = "completed";

    // Post tournament completion message
    const champion = getPlayerStats(tournament)
      ? Object.entries(getPlayerStats(tournament)).sort(
          (a, b) => b[1].won - a[1].won,
        )[0][0]
      : "TBD";
    const championId = extractUserId(champion);
    const championMention =
      championId && champion !== "TBD" ? `<@${championId}>` : "";

    await client.chat.postMessage({
      channel: channelId,
      text: `${championMention ? championMention + " " : ""}🎊 *${tournament.name} Tournament Complete!*\n\n📊 *Final Standings:*\n${formatStandings(tournament)}\n\n🏆 Champion: ${formatPlayerMention(champion)}`,
    });
  }

  return true;
}

// Generate Swiss pairings
function generateSwissPairings(tournament, roundNumber) {
  const stats = getPlayerStats(tournament);
  const now = new Date();

  if (roundNumber === 1) {
    // Random pairings for round 1
    const shuffled = shuffleArray(tournament.players);
    const pairings = [];

    for (let i = 0; i < shuffled.length; i += 2) {
      if (i + 1 < shuffled.length) {
        pairings.push({
          player1: shuffled[i],
          player2: shuffled[i + 1],
          round: roundNumber,
          matchNumber: Math.floor(i / 2) + 1,
          status: "pending",
          createdAt: now,
        });
      } else {
        // Odd player gets a bye
        pairings.push({
          player1: shuffled[i],
          player2: null,
          round: roundNumber,
          matchNumber: Math.floor(i / 2) + 1,
          status: "bye",
          winner: shuffled[i],
          createdAt: now,
        });
      }
    }

    return pairings;
  }

  // For subsequent rounds, pair players by similar records
  const sortedPlayers = Object.entries(stats)
    .sort((a, b) => {
      if (b[1].won !== a[1].won) return b[1].won - a[1].won;
      return b[1].pointsDiff - a[1].pointsDiff;
    })
    .map(([player]) => player);

  // Get list of who has played whom
  const hasPlayed = {};
  tournament.players.forEach((p) => (hasPlayed[p] = new Set()));
  tournament.matches.forEach((m) => {
    if (m.player2) {
      hasPlayed[m.player1].add(m.player2);
      hasPlayed[m.player2].add(m.player1);
    }
  });

  const pairings = [];
  const paired = new Set();

  for (let i = 0; i < sortedPlayers.length; i++) {
    if (paired.has(sortedPlayers[i])) continue;

    let opponent = null;
    // Find nearest player they haven't played yet
    for (let j = i + 1; j < sortedPlayers.length; j++) {
      if (
        !paired.has(sortedPlayers[j]) &&
        !hasPlayed[sortedPlayers[i]].has(sortedPlayers[j])
      ) {
        opponent = sortedPlayers[j];
        paired.add(sortedPlayers[j]);
        break;
      }
    }

    // If no unpaired opponent found, just pair with next available
    if (!opponent) {
      for (let j = i + 1; j < sortedPlayers.length; j++) {
        if (!paired.has(sortedPlayers[j])) {
          opponent = sortedPlayers[j];
          paired.add(sortedPlayers[j]);
          break;
        }
      }
    }

    paired.add(sortedPlayers[i]);

    pairings.push({
      player1: sortedPlayers[i],
      player2: opponent,
      round: roundNumber,
      matchNumber: pairings.length + 1,
      status: opponent ? "pending" : "bye",
      winner: opponent ? null : sortedPlayers[i],
      createdAt: now,
    });
  }

  return pairings;
}

// Helper function to get player stats
function getPlayerStats(tournament) {
  const stats = {};

  tournament.players.forEach((player) => {
    stats[player] = {
      played: 0,
      won: 0,
      lost: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      pointsDiff: 0,
    };
  });

  // Guard against undefined matches array
  if (tournament.matches && Array.isArray(tournament.matches)) {
    tournament.matches.forEach((match) => {
      stats[match.player1].played++;
      stats[match.player2].played++;
      stats[match.player1].pointsFor += match.score1;
      stats[match.player1].pointsAgainst += match.score2;
      stats[match.player2].pointsFor += match.score2;
      stats[match.player2].pointsAgainst += match.score1;

      if (match.score1 > match.score2) {
        stats[match.player1].won++;
        stats[match.player2].lost++;
      } else {
        stats[match.player2].won++;
        stats[match.player1].lost++;
      }
    });
  }

  Object.keys(stats).forEach((player) => {
    stats[player].pointsDiff =
      stats[player].pointsFor - stats[player].pointsAgainst;
  });

  return stats;
}

// Helper function to format standings
function formatStandings(tournament) {
  const stats = getPlayerStats(tournament);
  const sortedPlayers = Object.entries(stats).sort((a, b) => {
    // Sort by wins, then point difference
    if (b[1].won !== a[1].won) return b[1].won - a[1].won;
    return b[1].pointsDiff - a[1].pointsDiff;
  });

  let output = `*🏓 ${tournament.name} - Standings*\n\n`;
  output += "```";
  output += "Rank | Player           | W | L | PF | PA | Diff\n";
  output += "-----+------------------+---+---+----+----+------\n";

  sortedPlayers.forEach(([player, stat], index) => {
    const playerName = player.substring(0, 16).padEnd(16);
    output += `${(index + 1).toString().padStart(4)} | ${playerName} | ${stat.won.toString().padStart(1)} | ${stat.lost.toString().padStart(1)} | ${stat.pointsFor.toString().padStart(2)} | ${stat.pointsAgainst.toString().padStart(2)} | ${stat.pointsDiff.toString().padStart(4)}\n`;
  });
  output += "```";

  return output;
}

// Command handler
app.command("/tt", async ({ command, ack, respond, client }) => {
  await ack();

  const args = command.text.trim().split(/\s+/);
  const subcommand = args[0]?.toLowerCase();
  const channelId = command.channel_id;

  try {
    switch (subcommand) {
      case "create": {
        // Parse: /tt create player1, player2, player3
        // Or: /tt create "Tournament Name" player1, player2, player3

        const fullText = args.slice(1).join(" ");
        if (!fullText) {
          await respond(
            "❌ Please provide players. Usage: `/tt create player1, player2, player3`",
          );
          return;
        }

        let tournamentName = "Table Tennis Tournament";
        let playersText = fullText;

        // Check if starts with a quoted tournament name
        const quotedMatch = fullText.match(/^["']([^"']+)["']\s+(.+)$/);
        if (quotedMatch) {
          tournamentName = quotedMatch[1];
          playersText = quotedMatch[2];
        }

        // Parse players - can be @mentions or plain text names
        const players = playersText
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p.length > 0);

        if (players.length < 2) {
          await respond(
            "❌ You need at least 2 players to create a tournament.",
          );
          return;
        }

        // Calculate number of rounds for Swiss format
        const numRounds = Math.max(3, Math.ceil(Math.log2(players.length)));

        // Generate first round
        const firstRoundFixtures = generateSwissPairings(
          { players, fixtures: [] },
          1,
        );

        try {
          const tournament = await createTournament(channelId, {
            name: tournamentName,
            format: "swiss",
            players: players,
            matches: [],
            currentRound: 1,
            totalRounds: numRounds,
            fixtures: [firstRoundFixtures],
            status: "active",
            createdBy: command.user_id,
          });

          // Build first round fixtures text
          const fixturesText = firstRoundFixtures
            .map((m) => {
              const matchCode = `R${m.round}M${m.matchNumber}`;
              if (m.status === "bye") {
                return `• ${matchCode}: ${formatPlayerMention(m.player1)} (bye - advances automatically)`;
              }
              return `• ${matchCode}: ${formatPlayerMention(m.player1)} vs ${formatPlayerMention(m.player2)}`;
            })
            .join("\n");

          // Get list of players in first round for tagging
          const playersInFirstRound = new Set();
          firstRoundFixtures.forEach((m) => {
            const p1Id = extractUserId(m.player1);
            const p2Id = extractUserId(m.player2);
            if (p1Id) playersInFirstRound.add(`<@${p1Id}>`);
            if (p2Id) playersInFirstRound.add(`<@${p2Id}>`);
          });
          const mentionsText =
            playersInFirstRound.size > 0
              ? `${Array.from(playersInFirstRound).join(" ")} `
              : "";

          // Post tournament creation announcement
          const creationMessage = `${mentionsText}🏓 *${tournamentName}* Tournament Created!\n\n*Format:* Swiss\n*Players (${players.length}):*\n${players.map((p) => `• ${formatPlayerMention(p)}`).join("\n")}\n\n*Tournament Info:*\n• Total Rounds: ${numRounds}\n• Status: Starting Round 1\n\n*Round 1 Matches:*\n${fixturesText}\n\nLog results with \`/tt result R1M1 11-9\` or \`/tt result player1 player2 11-9\``;

          await client.chat.postMessage({
            channel: channelId,
            text: creationMessage,
          });

          await respond({
            text: `✅ Tournament created! View all matches with \`/tt fixtures\``,
          });
        } catch (error) {
          console.error("Error creating tournament:", error);
          await respond(`❌ ${error.message}`);
        }
        break;
      }

      case "result": {
        const tournament = await getTournament(channelId);
        if (!tournament) {
          await respond(
            "❌ No tournament exists in this channel. Create one with `/tt create player1, player2, player3`",
          );
          return;
        }

        if (tournament.status !== "active") {
          await respond("❌ The tournament is not active.");
          return;
        }

        // Auto-fail stale matches that have exceeded the timeout
        const staleMatches = checkAndAutoFailStaleMatches(tournament);
        if (staleMatches.length > 0) {
          await postStaleMatchMessage(
            client,
            channelId,
            tournament,
            staleMatches,
          );
          await handleRoundCompletion(client, tournament, channelId);
          await updateTournament(channelId, {
            fixtures: tournament.fixtures,
            currentRound: tournament.currentRound,
            status: tournament.status,
          });
        }

        // Parse: /tt result player1 player2 11-9
        // Or: /tt result R1M2 11-9 (using round and match number)
        if (args.length < 3) {
          await respond(
            "❌ Invalid format. Use: `/tt result player1 player2 11-9` or `/tt result R1M1 11-9`",
          );
          return;
        }

        const scoreArg = args[args.length - 1];
        const scoreMatch = scoreArg.match(/(\d+)-(\d+)/);

        if (!scoreMatch) {
          await respond(
            "❌ Invalid score format. Use: `/tt result player1 player2 11-9`",
          );
          return;
        }

        const score1 = parseInt(scoreMatch[1]);
        const score2 = parseInt(scoreMatch[2]);

        let player1,
          player2,
          fixtureMatch = null;

        // Check if using match notation (R1M1)
        const matchNotation = args[1].match(/^R(\d+)M(\d+)$/i);
        if (matchNotation) {
          const roundNum = parseInt(matchNotation[1]);
          const matchNum = parseInt(matchNotation[2]);

          const round = tournament.fixtures[roundNum - 1];
          if (!round) {
            await respond(`❌ Round ${roundNum} does not exist.`);
            return;
          }

          fixtureMatch = round.find((m) => m.matchNumber === matchNum);
          if (!fixtureMatch) {
            await respond(
              `❌ Match ${matchNum} in Round ${roundNum} does not exist.`,
            );
            return;
          }

          if (fixtureMatch.status === "completed") {
            await respond(`❌ This match has already been played.`);
            return;
          }

          if (fixtureMatch.status === "bye") {
            await respond(
              `❌ This is a bye match - ${fixtureMatch.player1} advances automatically.`,
            );
            return;
          }

          if (fixtureMatch.status === "awaiting") {
            await respond(
              `❌ This match is awaiting players from a previous round. Players have not yet been determined.`,
            );
            return;
          }

          player1 = fixtureMatch.player1;
          player2 = fixtureMatch.player2;
        } else {
          // Parse player names
          const playerText = args.slice(1, -1).join(" ");

          // Try to find two players
          const mentions = playerText.match(/<@[A-Z0-9]+>/g);

          if (mentions && mentions.length >= 2) {
            player1 = mentions[0];
            player2 = mentions[1];
          } else {
            let splitPattern = / vs | v | - |, /i;
            let parts = playerText.split(splitPattern);

            if (parts.length >= 2) {
              player1 = parts[0].trim();
              player2 = parts[1].trim();
            } else {
              const words = playerText.trim().split(/\s+/);
              if (words.length < 2) {
                await respond(
                  "❌ Could not identify two players. Use: `/tt result player1 player2 11-9`",
                );
                return;
              }
              const midpoint = Math.floor(words.length / 2);
              player1 = words.slice(0, midpoint).join(" ");
              player2 = words.slice(midpoint).join(" ");
            }
          }

          // Fuzzy match players
          const findPlayer = (input) => {
            const inputLower = input.toLowerCase().trim();
            return tournament.players.find((p) => {
              const pLower = p.toLowerCase().trim();
              return (
                pLower === inputLower ||
                pLower.includes(inputLower) ||
                inputLower.includes(pLower)
              );
            });
          };

          player1 = findPlayer(player1);
          player2 = findPlayer(player2);

          if (!player1 || !player2) {
            await respond(
              `❌ Could not find players in tournament.\nPlayers in tournament: ${tournament.players.join(", ")}`,
            );
            return;
          }

          // Try to find the fixture for this match in upcoming fixtures
          const currentRoundFixtures =
            tournament.fixtures[tournament.currentRound - 1];
          if (currentRoundFixtures) {
            fixtureMatch = currentRoundFixtures.find(
              (m) =>
                (m.player1 === player1 && m.player2 === player2) ||
                (m.player1 === player2 && m.player2 === player1),
            );
          }

          // Validate that match exists and is pending
          if (!fixtureMatch) {
            await respond(
              `❌ No upcoming match found between ${player1} and ${player2}. Check \`/tt fixtures\` for upcoming matches.`,
            );
            return;
          }

          if (fixtureMatch.status === "completed") {
            await respond(`❌ This match has already been played.`);
            return;
          }

          if (fixtureMatch.status === "bye") {
            await respond(
              `❌ This is a bye match - ${fixtureMatch.player1} advances automatically.`,
            );
            return;
          }

          if (fixtureMatch.status === "awaiting") {
            await respond(
              `❌ This match is awaiting players from a previous round. Players have not yet been determined.`,
            );
            return;
          }
        }

        // Post result for approval - only players with Slack IDs need to approve
        const winner = score1 > score2 ? player1 : player2;

        // Determine which players need to approve (only those with Slack IDs)
        const player1Id = extractUserId(player1);
        const player2Id = extractUserId(player2);
        const playersNeedingApproval = [];
        if (player1Id)
          playersNeedingApproval.push({ name: player1, id: player1Id });
        if (player2Id)
          playersNeedingApproval.push({ name: player2, id: player2Id });

        let approvalText = "";
        if (playersNeedingApproval.length === 0) {
          approvalText = "_No Slack users - result will be auto-confirmed._";
        } else if (playersNeedingApproval.length === 1) {
          approvalText = `_${playersNeedingApproval[0].name} must react with :white_check_mark: to confirm._`;
        } else {
          approvalText =
            "_Both players must react with :white_check_mark: to confirm._";
        }

        // Tag players for notification
        const player1MentionId = extractUserId(player1);
        const player2MentionId = extractUserId(player2);
        const playerMentionTags = [];
        if (player1MentionId) playerMentionTags.push(`<@${player1MentionId}>`);
        if (player2MentionId) playerMentionTags.push(`<@${player2MentionId}>`);
        const mentionTagsText =
          playerMentionTags.length > 0 ? `${playerMentionTags.join(" ")} ` : "";

        const resultMessage = await client.chat.postMessage({
          channel: channelId,
          text: `${mentionTagsText}⏳ *Result Pending Approval*\n\n${formatPlayerMention(player1)} ${score1} - ${score2} ${formatPlayerMention(player2)}\n🏆 Winner: ${formatPlayerMention(winner)}\n\n${approvalText}`,
        });

        // Store pending result with tournament data
        pendingResults[resultMessage.ts] = {
          channelId,
          player1,
          player2,
          score1,
          score2,
          fixtureMatch,
          tournament,
          approvals: new Set(),
          playersNeedingApproval,
          submittedBy: command.user_id,
          messageTs: resultMessage.ts,
        };

        // Auto-finalize if no players need approval
        if (playersNeedingApproval.length === 0) {
          await finalizeResult(client, pendingResults[resultMessage.ts]);
        }

        break;
      }

      case "fixtures":
      case "matches": {
        const tournament = await getTournament(channelId);
        if (!tournament) {
          await respond(
            "❌ No tournament exists in this channel. Create one with `/tt create player1, player2, player3`",
          );
          return;
        }

        // Auto-fail stale matches that have exceeded the timeout
        const staleMatches = checkAndAutoFailStaleMatches(tournament);
        if (staleMatches.length > 0) {
          await postStaleMatchMessage(
            client,
            channelId,
            tournament,
            staleMatches,
          );
          await handleRoundCompletion(client, tournament, channelId);
          await updateTournament(channelId, {
            fixtures: tournament.fixtures,
            currentRound: tournament.currentRound,
            status: tournament.status,
          });
        }

        let output = `*🏓 ${tournament.name} - Fixtures*\n`;
        output += `*Format:* Swiss\n`;
        output += `*Current Round:* ${tournament.currentRound} of ${tournament.totalRounds}\n\n`;

        // Show current round matches
        const currentRoundFixtures =
          tournament.fixtures[tournament.currentRound - 1];
        if (currentRoundFixtures) {
          output += `*Round ${tournament.currentRound}:*\n`;
          currentRoundFixtures.forEach((match) => {
            const status =
              match.status === "completed"
                ? `✅ ${match.score1}-${match.score2}`
                : match.status === "bye"
                  ? "🔹 BYE"
                  : match.status === "awaiting"
                    ? "⏳ TBD"
                    : "⚪ Pending";

            const player2Display = match.player2 || "BYE";
            output += `• R${match.round}M${match.matchNumber}: ${match.player1} vs ${player2Display} ${status}\n`;
          });
        }

        // Show next round if it exists
        if (tournament.currentRound < tournament.totalRounds) {
          const nextRoundFixtures =
            tournament.fixtures[tournament.currentRound];
          if (nextRoundFixtures) {
            output += `\n*Round ${tournament.currentRound + 1}:*\n`;
            nextRoundFixtures.slice(0, 5).forEach((match) => {
              const player1Display = match.player1 || "TBD";
              const player2Display = match.player2 || "TBD";
              output += `• R${match.round}M${match.matchNumber}: ${player1Display} vs ${player2Display}\n`;
            });
            if (nextRoundFixtures.length > 5) {
              output += `_... and ${nextRoundFixtures.length - 5} more matches_\n`;
            }
          }
        }

        output += `\nUse \`/tt result R1M1 11-9\` to log results by match code.`;

        await respond(output);
        break;
      }

      case "standings":
      case "status": {
        const tournament = await getTournament(channelId);
        if (!tournament) {
          await respond(
            "❌ No tournament exists in this channel. Create one with `/tt create player1, player2, player3`",
          );
          return;
        }

        // Auto-fail stale matches that have exceeded the timeout
        const staleMatches = checkAndAutoFailStaleMatches(tournament);
        if (staleMatches.length > 0) {
          await postStaleMatchMessage(
            client,
            channelId,
            tournament,
            staleMatches,
          );
          await handleRoundCompletion(client, tournament, channelId);
          await updateTournament(channelId, {
            fixtures: tournament.fixtures,
            currentRound: tournament.currentRound,
            status: tournament.status,
          });
        }

        let output = `*🏓 ${tournament.name}*\n`;
        output += `*Format:* Swiss\n`;
        output += `*Round:* ${tournament.currentRound} of ${tournament.totalRounds}\n`;
        output += `*Players:* ${tournament.players.length}\n`;
        output += `*Matches Played:* ${tournament.matches.length}\n\n`;

        if (tournament.matches.length > 0) {
          output += formatStandings(tournament);

          output += `\n*Recent Matches:*\n`;
          const recentMatches = tournament.matches.slice(-5).reverse();
          recentMatches.forEach((match) => {
            const result = `${match.player1} ${match.score1} - ${match.score2} ${match.player2}`;
            output += `• ${result}\n`;
          });
        } else {
          output += `*Players:*\n${tournament.players.map((p) => `• ${p}`).join("\n")}\n\n`;
          output += `No matches have been played yet.\n`;
          output += `Use \`/tt fixtures\` to see upcoming matches.`;
        }

        await respond(output);
        break;
      }

      case "delete": {
        const tournament = await getTournament(channelId);
        if (!tournament) {
          await respond("❌ No tournament exists in this channel.");
          return;
        }

        // Check if user is the tournament creator
        if (tournament.createdBy !== command.user_id) {
          await respond("❌ Only the tournament creator can delete it.");
          return;
        }

        const tournamentName = tournament.name;
        await deleteTournament(channelId);

        await client.chat.postMessage({
          channel: channelId,
          text: `🗑️ *${tournamentName}* tournament has been deleted by <@${command.user_id}>.`,
        });

        await respond({
          text: `✅ Tournament deleted successfully.`,
        });
        break;
      }

      case "help":
      default: {
        await respond({
          text: `*🏓 Table Tennis Bot Commands*

*Tournament Management:*
\`/tt create player1, player2, player3\` - Create Swiss tournament
\`/tt create "Name" player1, player2\` - Create with custom name
\`/tt delete\` - Delete tournament (creator only)

*During Tournament:*
\`/tt fixtures\` - View upcoming matches
\`/tt result player1 player2 11-9\` - Log a match result (requires approval)
\`/tt result R1M1 11-9\` - Log result by match code
\`/tt standings\` - View current standings
\`/tt status\` - View tournament status

*Examples:*
\`/tt create Alice, Bob, Charlie, Dana\`
\`/tt create "Spring Championship" Alice, Bob, Charlie\`
\`/tt result Alice Bob 11-9\`
\`/tt result R1M2 11-7\`

*Notes:*
• Players can be plain names (for people not in Slack) or @mentions for Slack users
• Only Slack users (@mentions) need to approve results with :white_check_mark:
• Players without Slack accounts are auto-approved
• Only the tournament creator can delete the tournament`,
        });
        break;
      }
    }
  } catch (error) {
    console.error(error);
    await respond("❌ An error occurred. Please try again.");
  }
});

// Function to finalize result after approvals
async function finalizeResult(client, pendingResult) {
  const {
    channelId,
    player1,
    player2,
    score1,
    score2,
    fixtureMatch,
    messageTs,
    tournament,
  } = pendingResult;

  if (!tournament) return;

  // Record the match
  const matchRecord = {
    player1,
    player2,
    score1,
    score2,
    round: fixtureMatch ? fixtureMatch.round : tournament.currentRound,
    recordedAt: new Date(),
  };

  tournament.matches.push(matchRecord);

  // Update fixture status
  if (fixtureMatch) {
    fixtureMatch.status = "completed";
    fixtureMatch.score1 = score1;
    fixtureMatch.score2 = score2;
    fixtureMatch.winner = score1 > score2 ? player1 : player2;
  }

  const roundComplete = await handleRoundCompletion(
    client,
    tournament,
    channelId,
  );

  const winner = score1 > score2 ? player1 : player2;

  // Delete the pending approval message
  await client.chat.delete({
    channel: channelId,
    ts: messageTs,
  });

  // Post result confirmation to channel for visibility (if not a bye and round hasn't already been posted)
  if (!roundComplete) {
    const currentRoundFixtures =
      tournament.fixtures[tournament.currentRound - 1];
    const remainingMatches = currentRoundFixtures.filter(
      (m) => m.status === "pending",
    ).length;

    // Tag players if they have Slack accounts
    const player1Id = extractUserId(player1);
    const player2Id = extractUserId(player2);
    const playerMentions = [];
    if (player1Id) playerMentions.push(`<@${player1Id}>`);
    if (player2Id) playerMentions.push(`<@${player2Id}>`);
    const mentionsText =
      playerMentions.length > 0 ? `${playerMentions.join(" ")} ` : "";

    await client.chat.postMessage({
      channel: channelId,
      text: `${mentionsText}✅ *Result Confirmed*\n\n${formatPlayerMention(player1)} ${score1} - ${score2} ${formatPlayerMention(player2)}\n🏆 Winner: ${formatPlayerMention(winner)}\n\n⏳ ${remainingMatches} match${remainingMatches === 1 ? "" : "es"} remaining in Round ${tournament.currentRound}`,
    });
  }

  // Save tournament to database
  await updateTournament(channelId, {
    matches: tournament.matches,
    fixtures: tournament.fixtures,
    currentRound: tournament.currentRound,
    status: tournament.status,
    updatedAt: new Date(),
  });

  // Clean up pending result
  delete pendingResults[messageTs];
}

// Handle reaction approvals
app.event("reaction_added", async ({ event, client }) => {
  const { reaction, item, user } = event;

  // Only process checkmark reactions
  if (reaction !== "white_check_mark") return;

  // Check if this is for a pending result
  const pendingResult = pendingResults[item.ts];
  if (!pendingResult) return;

  const { playersNeedingApproval, channelId } = pendingResult;

  // If no players need approval, ignore reactions
  if (playersNeedingApproval.length === 0) {
    return;
  }

  // Check if reactor is one of the players needing approval
  const isAuthorizedPlayer = playersNeedingApproval.some((p) => p.id === user);

  if (!isAuthorizedPlayer) {
    return;
  }

  // Record the approval
  pendingResult.approvals.add(user);

  // Check if all required approvals are received
  const allApprovalsReceived = playersNeedingApproval.every((p) =>
    pendingResult.approvals.has(p.id),
  );

  if (allApprovalsReceived) {
    // All required approvals received - finalize
    await finalizeResult(client, pendingResult);
  } else {
    // Update message to show progress
    const approvalsReceived = pendingResult.approvals.size;
    const approvalsNeeded = playersNeedingApproval.length;
    const approvalText =
      approvalsNeeded === 1
        ? "_Approval received._"
        : `_${approvalsReceived}/${approvalsNeeded} approvals received._`;

    // Extract player IDs for mention tags
    const playerMentionIds = new Set();
    playersNeedingApproval.forEach((p) => {
      const match = p.name.match(/<@([A-Z0-9]+)>/);
      if (match) {
        playerMentionIds.add(match[1]);
      }
    });
    const mentionTags = Array.from(playerMentionIds)
      .map((id) => `<@${id}>`)
      .join(" ");

    await client.chat.update({
      channel: channelId,
      ts: item.ts,
      text: `${mentionTags}\n⏳ *Result Pending Approval*\n\n${formatPlayerMention(pendingResult.player1)} ${pendingResult.score1} - ${pendingResult.score2} ${formatPlayerMention(pendingResult.player2)}\n🏆 Winner: ${formatPlayerMention(pendingResult.score1 > pendingResult.score2 ? pendingResult.player1 : pendingResult.player2)}\n\n${approvalText}`,
    });
  }
});

// Check all tournaments for stale matches and auto-fail them
async function checkAllTournamentsForStaleMatches() {
  const allTournaments = await getAllActiveTournaments();

  for (const tournament of allTournaments) {
    const staleMatches = checkAndAutoFailStaleMatches(tournament);

    if (staleMatches.length > 0) {
      console.log(
        `⚠️ Found and auto-failed stale matches in tournament "${tournament.name}" (${tournament.channelId})`,
      );
      try {
        await postStaleMatchMessage(
          app.client,
          tournament.channelId,
          tournament,
          staleMatches,
        );
        await handleRoundCompletion(
          app.client,
          tournament,
          tournament.channelId,
        );
        await updateTournament(tournament.channelId, {
          fixtures: tournament.fixtures,
          currentRound: tournament.currentRound,
          status: tournament.status,
        });
        console.log(
          `✅ Auto-failed stale matches in tournament "${tournament.name}" (${tournament.channelId})`,
        );
      } catch (error) {
        console.error(
          `Failed to update tournament ${tournament.channelId}:`,
          error,
        );
      }
    }
  }
}

// Send fixture reminders at regular intervals
async function sendFixtureReminders() {
  const allTournaments = await getAllActiveTournaments();

  for (const tournament of allTournaments) {
    const channelId = tournament.channelId;

    // Get pending matches in current round
    const currentRoundFixtures =
      tournament.fixtures[tournament.currentRound - 1];
    if (!currentRoundFixtures) continue;

    const pendingMatches = currentRoundFixtures.filter(
      (m) => m.status === "pending",
    );

    // Only send reminder if there are pending matches
    if (pendingMatches.length === 0) continue;

    // Build fixtures text
    const fixturesText = pendingMatches
      .map((m) => {
        const matchCode = `R${m.round}M${m.matchNumber}`;
        return `• ${matchCode}: ${formatPlayerMention(m.player1)} vs ${formatPlayerMention(m.player2)}`;
      })
      .join("\n");

    // Extract player IDs for mention tags
    const playerMentionIds = new Set();
    pendingMatches.forEach((m) => {
      const p1Id = extractUserId(m.player1);
      const p2Id = extractUserId(m.player2);
      if (p1Id) playerMentionIds.add(p1Id);
      if (p2Id) playerMentionIds.add(p2Id);
    });
    const mentionTags = Array.from(playerMentionIds)
      .map((id) => `<@${id}>`)
      .join(" ");

    const reminderMessage = `${mentionTags}\n⏰ *Fixture Reminder* - Round ${tournament.currentRound}\n\n${fixturesText}\n\nLog results with \`/tt result R1M1 11-9\` or \`/tt result player1 player2 11-9\``;

    try {
      await app.client.chat.postMessage({
        channel: channelId,
        text: reminderMessage,
      });
    } catch (error) {
      console.error(`Failed to send reminder to ${channelId}:`, error);
    }
  }
}

// Start stale match check interval (every 1 day)
const STALE_CHECK_INTERVAL =
  process.env.STALE_CHECK_INTERVAL || 24 * 60 * 60 * 1000; // 24 hours
//   process.env.STALE_CHECK_INTERVAL || 5 * 1000; // 24 hours

// Start fixture reminder interval (every 1 week)
const REMINDER_INTERVAL =
  process.env.REMINDER_INTERVAL || 7 * 24 * 60 * 60 * 1000; // 7 days * 24 hours * 60 minutes * 60 seconds * 1000 ms
setInterval(sendFixtureReminders, REMINDER_INTERVAL);
setInterval(checkAllTournamentsForStaleMatches, STALE_CHECK_INTERVAL);

const start = async () => {
  try {
    // Ensure MongoDB connection is ready
    if (mongoose.connection.readyState !== 1) {
      await new Promise((resolve) => {
        mongoose.connection.on("connected", resolve);
      });
    }

    await app.start(process.env.PORT || 3000);
    console.log("⚡️ Table Tennis Bot is running!");
    console.log(
      `📊 Connected to MongoDB: ${process.env.MONGODB_URL || "mongodb://localhost:27017/table-tennis-bot"}`,
    );

    // Check for stale matches immediately on startup
    await checkAllTournamentsForStaleMatches();
  } catch (error) {
    console.error("❌ Failed to start bot:", error);
    process.exit(1);
  }
};
start();
