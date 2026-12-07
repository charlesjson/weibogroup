package main

type menuEntry struct {
	Command string
	Key     string
}

var menu = []menuEntry{
	{"start", "bot.command.start"},
	{"menu", "bot.command.menu"},
	{"bind", "bot.command.bind"},
	{"status", "bot.command.status"},
	{"rules", "bot.command.rules"},
	{"addrule", "bot.command.addRule"},
	{"watchuser", "bot.command.watchUser"},
	{"setrule", "bot.command.setRule"},
	{"mute", "bot.command.mute"},
	{"unmute", "bot.command.unmute"},
	{"delrule", "bot.command.deleteRule"},
	{"stats", "bot.command.stats"},
	{"recent", "bot.command.recent"},
	{"groups", "bot.command.groups"},
	{"usegroup", "bot.command.useGroup"},
	{"ask", "bot.command.ask"},
	{"daily", "bot.command.daily"},
	{"prompts", "bot.command.prompts"},
	{"useprompt", "bot.command.usePrompt"},
	{"grants", "bot.command.grants"},
	{"grant", "bot.command.grant"},
	{"revoke", "bot.command.revoke"},
	{"help", "bot.command.help"},
}
