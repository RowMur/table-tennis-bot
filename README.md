# Table Tennis Tournament Bot for Slack

A Slack bot for running table tennis tournaments with Swiss and Knockout formats.

## Features

- 🏆 **Swiss Tournament Format** - All players compete in every round with smart pairing based on standings
- 🥊 **Knockout Format** - Single elimination bracket tournament
- 📊 **Live Standings** - Track wins, losses, and point differentials
- 📅 **Fixture Management** - See all upcoming matches
- ✅ **Result Approval** - Players with Slack accounts confirm results with emoji reactions
- 👥 **Flexible Player Names** - Support for both Slack users (@mentions) and non-Slack players (plain text names)
- 📢 **Channel Visibility** - Tournament creation, results, and round completion posted to channel for everyone to see

## Setup

1. Install dependencies:

```bash
pnpm install
```

2. Create a `.env` file with your Slack app credentials:

```bash
cp .env.example .env
```

3. Add your Slack tokens to `.env`:

```
SLACK_BOT_TOKEN=xoxb-your-bot-token-here
SLACK_SIGNING_SECRET=your-signing-secret-here
PORT=3000
```

4. Start the bot:

```bash
pnpm start
```

## Slack App Configuration

Your Slack app needs:

- **Slash Command**: `/tt` pointing to your bot URL (e.g., `https://your-domain.com/slack/events`)
- **Event Subscriptions**: Enable and subscribe to:
  - `reaction_added`
- **Bot Token Scopes**:
  - `commands`
  - `chat:write`
  - `reactions:read`

## Commands

### Creating Tournaments

**Swiss Tournament:**

```
/tt create swiss Alice, Bob, Charlie, Dana
```

**Knockout Tournament:**

```
/tt create knockout Alice, Bob, Charlie, Dana
```

**With Custom Name:**

```
/tt create "Spring Championship" swiss Alice, Bob, Charlie
```

When a tournament is created, an announcement is posted to the channel with:

- Tournament name and format
- All players in the tournament
- Number of rounds
- **Round 1 matches with match codes (e.g., R1M1, R1M2)**
- Instructions for logging results

This allows everyone to immediately see who plays in the first round.

### During Tournament

**View Fixtures:**

```
/tt fixtures
```

Shows all matches in the current round and upcoming rounds.

**Log Results (by player names):**

```
/tt result Alice Bob 11-9
/tt result @john @jane 11-7
```

**Log Results (by match code):**

```
/tt result R1M1 11-9
```

Use the match code (e.g., R1M1 = Round 1, Match 1) shown in fixtures.

**Important:** Results can only be logged for matches that are pending in the current round. You cannot log results for:

- Completed matches (already played)
- Bye matches (single player advances automatically)
- Awaiting matches (in future rounds where players haven't been determined yet)

To see which matches are available to log results for, use `/tt fixtures`.

**Approving Results:**

Results require approval only from players with Slack accounts:

1. The bot posts a pending result message
2. Any Slack users involved in the match must react with ✅ emoji
3. Players without Slack accounts (plain text names) don't need to approve
4. Once all Slack users have reacted, the result is confirmed and recorded
5. The message updates to show "Result Confirmed"
6. A confirmation message is posted to the channel showing the result and remaining matches

Examples:

- `Alice (@slack-user) vs Bob (plain name)` → Only Alice needs to approve
- `@Alice vs @Bob` → Both need to approve
- `Alice (plain) vs Bob (plain)` → Auto-confirmed, no approval needed

**Round Completion:**

When all matches in a round are completed:

1. A channel message is posted showing:
   - Current tournament standings
   - All matches in the next round
   - Instructions for logging results
2. Tournament automatically advances to next round
3. For Swiss: Players are re-paired based on standings

**Tournament Completion:**

When the final round is complete:

1. A channel message shows final standings and tournament champion
2. Tournament status is marked as complete

This ensures everyone stays informed of tournament progress.

**View Standings:**

```
/tt standings
```

Shows current standings with wins, losses, points for/against, and point differential.

**View Status:**

```
/tt status
```

Shows tournament info, current round, and recent matches.

## Tournament Formats

### Swiss System

- All players compete in every round
- Round 1: Random pairings
- Subsequent rounds: Players paired by similar standings
- Avoids rematches when possible
- Number of rounds: `ceil(log2(players))` with minimum of 3

### Knockout (Single Elimination)

- Players paired randomly in first round
- Winners advance to next round
- Automatic bracket progression
- Number of rounds: `ceil(log2(players))`

## Example Workflow

1. Create a tournament:

   ```
   /tt create swiss Alice, Bob, Charlie, Dana, Eve, Frank
   ```

2. View the fixtures:

   ```
   /tt fixtures
   ```

   Output shows:

   ```
   Round 1:
   • R1M1: Alice vs Bob ⚪ Pending
   • R1M2: Charlie vs Dana ⚪ Pending
   • R1M3: Eve vs Frank ⚪ Pending
   ```

3. Log results:

   ```
   /tt result R1M1 11-9
   /tt result R1M2 11-7
   /tt result R1M3 11-5
   ```

4. When all Round 1 matches complete, Round 2 is automatically generated

5. Check standings anytime:
   ```
   /tt standings
   ```

## Notes

- Player names can be plain text (for people not in Slack) or @mentions
- One tournament per Slack channel
- Tournament data is stored in memory (restart clears all tournaments)
- For production, implement database storage

## License

ISC
