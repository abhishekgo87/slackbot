import "dotenv/config";

import { WebClient } from "@slack/web-api";
import express from "express";
import { google } from "googleapis";

const app = express();
const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

// Google Sheets setup
import credentials from "./credentials.json" with { type: "json" };
import token from "./token.json" with { type: "json" };

const { client_id, client_secret, redirect_uris } = credentials.installed;

const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris[0]
);

oAuth2Client.setCredentials(token);

const sheets = google.sheets({
    version: "v4",
    auth: oAuth2Client,
});

const SPREADSHEET_ID = "10ds758gYuZab8Cd2LcTaOM0bEfyXsb-N17d03RIK2D8";

let attendance = {};

app.use(express.json());

// Format date DD-MM-YYYY
function formatDate(date) {
    const d = String(date.getDate()).padStart(2, "0");
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const y = date.getFullYear();
    return `${d}-${m}-${y}`;
}

// Get Slack username
async function getUserName(userId) {
    try {
        const res = await slack.users.info({ user: userId });
        return res.user.profile.real_name || res.user.profile.display_name || userId;
    } catch (error) {
        console.error(error);
        return userId;
    }
}

// Get channel name
async function getChannelName(channelId) {
    try {
        const res = await slack.conversations.info({ channel: channelId });
        return res.channel.name;
    } catch {
        return channelId;
    }
}

// Find row in sheet (date + user + channel)
async function findRow(userName, date, channelName) {
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: "Sheet1!A2:C",
    });

    const rows = res.data.values || [];

    for (let i = 0; i < rows.length; i++) {
        const [rowDate, rowUser, rowChannel] = rows[i];
        if (
            rowDate === date &&
            rowUser === userName &&
            rowChannel === channelName
        ) {
            return i + 2;
        }
    }

    return null;
}

// Update Sheet
async function updateSheet(userName, channelName, action, time, workingHours = "") {
    const date = formatDate(time);
    let row = await findRow(userName, date, channelName);

    if (!row) {
        const values = [[
            date,
            userName,
            channelName,
            action === "Entry" ? time.toLocaleTimeString() : "",
            action === "Lunch Start" ? time.toLocaleTimeString() : "",
            action === "Lunch End" ? time.toLocaleTimeString() : "",
            action === "Exit" ? time.toLocaleTimeString() : "",
            workingHours,
        ]];

        await sheets.spreadsheets.values.append({
            spreadsheetId: SPREADSHEET_ID,
            range: "Sheet1!A:H",
            valueInputOption: "USER_ENTERED",
            resource: { values },
        });

    } else {
        const colMap = {
            "Entry": "D",
            "Lunch Start": "E",
            "Lunch End": "F",
            "Exit": "G",
        };

        await sheets.spreadsheets.values.update({
            spreadsheetId: SPREADSHEET_ID,
            range: `Sheet1!${colMap[action]}${row}`,
            valueInputOption: "USER_ENTERED",
            resource: {
                values: [[time.toLocaleTimeString()]],
            },
        });

        if (action === "Exit") {
            await sheets.spreadsheets.values.update({
                spreadsheetId: SPREADSHEET_ID,
                range: `Sheet1!H${row}`,
                valueInputOption: "USER_ENTERED",
                resource: {
                    values: [[workingHours]],
                },
            });
        }
    }
}

// Send DM
async function sendMessage(userId, text) {
    const dm = await slack.conversations.open({
        users: userId,
    });

    await slack.chat.postMessage({
        channel: dm.channel.id,
        text,
    });
}

app.post("/slack/events", async (req, res) => {

    if (req.headers["x-slack-retry-num"]) {
        return res.sendStatus(200);
    }

    if (req.body.type === "url_verification") {
        return res.send(req.body.challenge);
    }

    if (req.body.event?.bot_id) {
        return res.sendStatus(200);
    }

    if (req.body.event) {

        const text = req.body.event.text?.toLowerCase();
        const userId = req.body.event.user;
        const channelId = req.body.event.channel;
        const time = new Date();

        const today = formatDate(time);

        if (!attendance[userId] || attendance[userId].date !== today) {
            attendance[userId] = {
                date: today,
                step: null
            };
        }

        const userName = await getUserName(userId);
        const channelName = await getChannelName(channelId);

        // ENTRY
        if (text === "#entry") {
            if (!attendance[userId].step) {
                attendance[userId].entry = time;
                attendance[userId].step = "entry";

                await sendMessage(userId, `✅ Entry marked for ${userName}`);
                await updateSheet(userName, channelName, "Entry", time);

            } else {
                await sendMessage(userId, "⚠️ You cannot mark entry again today");
            }
        }

        // LUNCH START
        if (text === "#lunchstart") {
            if (attendance[userId].step === "entry") {
                attendance[userId].lunchStart = time;
                attendance[userId].step = "lunchstart";

                await sendMessage(userId, `Lunch started`);
                await updateSheet(userName, channelName, "Lunch Start", time);

            } else {
                await sendMessage(userId, "⚠️ Lunch start not allowed now");
            }
        }

        // LUNCH END
        if (text === "#lunchend") {
            if (attendance[userId].step === "lunchstart") {
                attendance[userId].lunchEnd = time;
                attendance[userId].step = "lunchend";

                await sendMessage(userId, `✅ Lunch ended`);
                await updateSheet(userName, channelName, "Lunch End", time);

            } else {
                await sendMessage(userId, "⚠️ Lunch end not allowed now");
            }
        }

        // EXIT
        if (text === "#exit") {
            if (
                attendance[userId].step === "entry" ||
                attendance[userId].step === "lunchend"
            ) {

                attendance[userId].exit = time;
                attendance[userId].step = "exit";

                const totalTime = attendance[userId].exit - attendance[userId].entry;

                let lunchTime = 0;

                if (
                    attendance[userId].lunchStart &&
                    attendance[userId].lunchEnd
                ) {
                    lunchTime =
                        attendance[userId].lunchEnd - attendance[userId].lunchStart;
                }

                const workingMs = totalTime - lunchTime;

                const hours = Math.floor(workingMs / (1000 * 60 * 60));
                const minutes = Math.floor((workingMs % (1000 * 60 * 60)) / (1000 * 60));

                const workingHours = `${hours}h ${minutes}m`;

                await sendMessage(
                    userId,
                    `📋 Daily Report for ${userName}
Entry: ${attendance[userId].entry.toLocaleTimeString()}
Lunch Start: ${attendance[userId].lunchStart ? attendance[userId].lunchStart.toLocaleTimeString() : "-"}
Lunch End: ${attendance[userId].lunchEnd ? attendance[userId].lunchEnd.toLocaleTimeString() : "-"}
Exit: ${attendance[userId].exit.toLocaleTimeString()}
Working Hours: ${workingHours}`
                );

                await updateSheet(userName, channelName, "Exit", time, workingHours);

            } else {
                await sendMessage(userId, "⚠️ Exit not allowed now");
            }
        }

        // HOURS
        if (text === "#hours") {
            if (attendance[userId].entry) {

                const endTime = attendance[userId].exit || new Date();

                const totalTime = endTime - attendance[userId].entry;

                const lunchTime =
                    attendance[userId].lunchEnd && attendance[userId].lunchStart
                        ? attendance[userId].lunchEnd - attendance[userId].lunchStart
                        : 0;

                const workingMs = totalTime - lunchTime;

                const hours = Math.floor(workingMs / (1000 * 60 * 60));
                const minutes = Math.floor((workingMs % (1000 * 60 * 60)) / (1000 * 60));

                await sendMessage(userId, `Current Working Hours: ${hours}h ${minutes}m`);

            } else {
                await sendMessage(userId, "No entry found");
            }
        }

        // STATUS
        if (text === "#status") {
            await sendMessage(
                userId,
                `Status for ${userName}
Entry: ${attendance[userId].entry ? "✔ Marked" : "❌ Pending"}
LunchStart: ${attendance[userId].lunchStart ? "✔ Marked" : "❌ Pending"}
LunchEnd: ${attendance[userId].lunchEnd ? "✔ Marked" : "❌ Pending"}
Exit: ${attendance[userId].exit ? "✔ Marked" : "❌ Pending"}`
            );
        }

        console.log(attendance);
    }

    res.sendStatus(200);
});

app.listen(3000, () => {
    console.log("Server running on port 3000");
});