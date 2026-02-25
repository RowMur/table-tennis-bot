require("dotenv").config();
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
});

// In-memory storage for tournaments (use a database in production)
const tournaments = {};

// Helper function to get player stats
function getPlayerStats(tournament) {
  const stats = {};
  
  tournament.players.forEach(player => {
    stats[player] = {
      played: 0,
      won: 0,
      lost: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      pointsDiff: 0
    };
  });

  tournament.matches.forEach(match => {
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

  Object.keys(stats).forEach(player => {
    stats[player].pointsDiff = stats[player].pointsFor - stats[player].pointsAgainst;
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
        // Or with tournament name: /tt create "Tournament Name" player1, player2, player3
        
        const fullText = args.slice(1).join(" ");
        if (!fullText) {
          await respond("❌ Please provide player names. Usage: `/tt create player1, player2, player3`");
          return;
        }

        let tournamentName = "Table Tennis Tournament";
        let playersText = fullText;

        // Check if starts with a quoted tournament name
        const quotedMatch = fullText.match(/^["']([^"']+)["']\s*(.+)$/);
        if (quotedMatch) {
          tournamentName = quotedMatch[1];
          playersText = quotedMatch[2];
        }

        // Parse players - can be @mentions or plain text names
        const players = playersText.split(",").map(p => p.trim()).filter(p => p.length > 0);
        
        if (players.length < 2) {
          await respond("❌ You need at least 2 players to create a tournament.");
          return;
        }

        tournaments[channelId] = {
          name: tournamentName,
          players: players,
          matches: [],
          status: "active",
          createdBy: command.user_id,
          createdAt: new Date()
        };

        await respond({
          text: `🏓 *${tournamentName}* has been created!\n\n*Players (${players.length}):*\n${players.map(p => `• ${p}`).join("\n")}\n\nLog results with: \`/tt result player1 player2 11-9\``
        });
        break;
      }

      case "result": {
        if (!tournaments[channelId]) {
          await respond("❌ No tournament exists in this channel. Create one with `/tt create [name]`");
          return;
        }

        const tournament = tournaments[channelId];
        if (tournament.status !== "active") {
          await respond("❌ The tournament is not active.");
          return;
        }

        // Parse: /tt result player1 player2 11-9
        // Players can be @mentions or plain text names
        if (args.length < 4) {
          await respond("❌ Invalid format. Use: `/tt result player1 player2 11-9`");
          return;
        }

        const scoreArg = args[args.length - 1];
        const scoreMatch = scoreArg.match(/(\d+)-(\d+)/);
        
        if (!scoreMatch) {
          await respond("❌ Invalid score format. Use: `/tt result player1 player2 11-9`");
          return;
        }

        const score1 = parseInt(scoreMatch[1]);
        const score2 = parseInt(scoreMatch[2]);

        // Everything between subcommand and score is player names
        const playerText = args.slice(1, -1).join(" ");
        
        // Try to find two players
        // First, check if there are @mentions
        const mentions = playerText.match(/<@[A-Z0-9]+>/g);
        
        let player1, player2;
        
        if (mentions && mentions.length >= 2) {
          // Use the mentions
          player1 = mentions[0];
          player2 = mentions[1];
        } else {
          // Parse as plain text - look for common separators or just split in half
          // Try common patterns: "player1 vs player2", "player1 - player2", "player1 player2"
          let splitPattern = / vs | v | - |, /i;
          let parts = playerText.split(splitPattern);
          
          if (parts.length >= 2) {
            player1 = parts[0].trim();
            player2 = parts[1].trim();
          } else {
            // Split by spaces and take first half and second half
            const words = playerText.trim().split(/\s+/);
            if (words.length < 2) {
              await respond("❌ Could not identify two players. Use: `/tt result player1 player2 11-9`");
              return;
            }
            const midpoint = Math.floor(words.length / 2);
            player1 = words.slice(0, midpoint).join(" ");
            player2 = words.slice(midpoint).join(" ");
          }
        }

        // Fuzzy match players to tournament roster
        const findPlayer = (input) => {
          const inputLower = input.toLowerCase().trim();
          return tournament.players.find(p => {
            const pLower = p.toLowerCase().trim();
            return pLower === inputLower || pLower.includes(inputLower) || inputLower.includes(pLower);
          });
        };

        const matchedPlayer1 = findPlayer(player1);
        const matchedPlayer2 = findPlayer(player2);

        if (!matchedPlayer1 || !matchedPlayer2) {
          await respond(`❌ Could not find players in tournament.\nLooking for: "${player1}" and "${player2}"\nPlayers in tournament: ${tournament.players.join(", ")}`);
          return;
        }

        tournament.matches.push({
          player1: matchedPlayer1,
          player2: matchedPlayer2,
          score1,
          score2,
          recordedBy: command.user_id,
          recordedAt: new Date()
        });

        const winner = score1 > score2 ? matchedPlayer1 : matchedPlayer2;
        await respond(`✅ Result recorded: ${matchedPlayer1} ${score1} - ${score2} ${matchedPlayer2}\n🏆 Winner: ${winner}`);
        break;
      }

      case "standings":
      case "status": {
        if (!tournaments[channelId]) {
          await respond("❌ No tournament exists in this channel. Create one with `/tt create [name]`");
          return;
        }

        const tournament = tournaments[channelId];
        
        let output = `*🏓 ${tournament.name}*\n`;
        output += `*Players:* ${tournament.players.length}\n`;
        output += `*Matches Played:* ${tournament.matches.length}\n\n`;

        if (tournament.matches.length > 0) {
          output += formatStandings(tournament);
          
          output += `\n*Recent Matches:*\n`;
          const recentMatches = tournament.matches.slice(-5).reverse();
          recentMatches.forEach(match => {
            const result = `${match.player1} ${match.score1} - ${match.score2} ${match.player2}`;
            output += `• ${result}\n`;
          });
        } else {
          output += `*Players:*\n${tournament.players.map(p => `• ${p}`).join("\n")}\n\n`;
          output += `No matches have been played yet.\n`;
          output += `Use \`/tt result player1 player2 11-9\` to log results.`;
        }

        await respond(output);
        break;
      }

      case "help":
      default: {
        await respond({
          text: `*🏓 Table Tennis Bot Commands*

*Tournament Management:*
\`/tt create player1, player2, player3\` - Create a tournament with players
\`/tt create "Tournament Name" player1, player2, player3\` - Create with custom name
\`/tt result player1 player2 11-9\` - Log a match result
\`/tt standings\` - View current standings
\`/tt status\` - View tournament status

*Examples:*
\`/tt create Alice, Bob, Charlie, Dana\`
\`/tt create "Spring Championship" Alice, Bob, Charlie\`
\`/tt result Alice Bob 11-9\`
\`/tt result @john @jane 11-7\`

*Note:* Players can be plain names (for people not in Slack) or @mentions for Slack users.`
        });
        break;
      }
    }
  } catch (error) {
    console.error(error);
    await respond("❌ An error occurred. Please try again.");
  }
});

const start = async () => {
  await app.start(process.env.PORT || 3000);
  console.log("⚡️ Table Tennis Bot is running!");
};
start();
