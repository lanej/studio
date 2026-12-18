-- UI fixture only: run the real Neovim composer, substituting the native transport
-- so screenshot capture does not send messages to an operator's live conversation.
vim.opt.runtimepath:prepend(assert(vim.env.COPYDESK_RUNTIME))
vim.opt.termguicolors = true
vim.opt.number = true
vim.opt.laststatus = 3
vim.opt.showmode = false
vim.opt.swapfile = false
vim.opt.statusline = "%!v:lua.CopydeskFixtureStatusline()"
vim.cmd.syntax("enable")
vim.cmd.filetype("on")
local colors = {
	Normal = { fg = "#D7DFD9", bg = "#0D1513" },
	NormalFloat = { fg = "#D7DFD9", bg = "#17231E" },
	FloatBorder = { fg = "#6B8575", bg = "#17231E" },
	FloatTitle = { fg = "#ACC8B7", bg = "#17231E", bold = true },
	FloatFooter = { fg = "#A3B1A7", bg = "#17231E" },
	Visual = { bg = "#26352D" },
	LineNr = { fg = "#6B8575" },
	Comment = { fg = "#9CAB9F", italic = true },
	Statement = { fg = "#95B5D3" },
	Identifier = { fg = "#8CC5CC" },
	String = { fg = "#B7CB91" },
	StatusLine = { fg = "#ACC8B7", bg = "#17231E" },
	NonText = { fg = "#3C4D44" },
	Directory = { fg = "#8CC5CC" },
	DiagnosticInfo = { fg = "#8CC5CC" },
	DiagnosticOk = { fg = "#A6CD82" },
	DiagnosticWarn = { fg = "#DDA783" },
	DiagnosticError = { fg = "#DF9A9A" },
	Title = { fg = "#ACC8B7", bold = true },
	Keyword = { fg = "#ACC8B7" },
	Function = { fg = "#8CC5CC" },
	Type = { fg = "#B7BDE3" },
	Boolean = { fg = "#C4B2D9" },
	Number = { fg = "#52B096" },
	Constant = { fg = "#6FA3DC" },
	["@markup.heading"] = { fg = "#ACC8B7", bold = true },
	["@markup.raw"] = { fg = "#B7CB91" },
	["@markup.link"] = { fg = "#95B5D3", underline = true },
	["@markup.link.url"] = { fg = "#A3B1A7" },
	["@markup.list"] = { fg = "#E8C88B" },
	["@markup.strong"] = { fg = "#D89DAE", bold = true },
}
for group, value in pairs(colors) do vim.api.nvim_set_hl(0, group, value) end
-- The optional FZF-Lua integration uses its actual window, process, and actions.
-- Restricted screenshot environments can replace only static input serialization:
-- no live RPC is needed for this picker, and fixture text is harmless.
if vim.env.COPYDESK_FZF_LUA then
	vim.opt.runtimepath:prepend(vim.env.COPYDESK_FZF_LUA)
	if vim.env.COPYDESK_FZF_NO_RPC == "1" then
		vim.g.fzf_lua_server = "copydesk-fixture-no-rpc"
		local shell = require("fzf-lua.shell")
		local original = shell.stringify_mt
		shell.stringify_mt = function(contents, opts)
			if type(contents) == "table" then
				local escaped = vim.tbl_map(vim.fn.shellescape, contents)
				return "printf '%s\\n' " .. table.concat(escaped, " ")
			end
			return original(contents, opts)
		end
	end
	require("fzf-lua").setup({
		fzf_bin = vim.env.COPYDESK_FZF_BIN or "fzf",
		fzf_colors = true,
		winopts = { border = "single", height = 0.82, width = 0.92, treesitter = { enabled = false } },
	})
	-- In the no-socket sandbox, run the exact production preview callback on
	-- fixture rows and feed its output to the real fzf native preview pane.
	-- The ordinary path exercises FZF-Lua's actual RPC data preview instead.
	if vim.env.COPYDESK_FZF_NO_RPC == "1" then
		local fzf = require("fzf-lua")
		local original = fzf.fzf_exec
		local sequence = 0
		fzf.fzf_exec = function(rows, opts)
			if type(opts.preview) == "table" and opts.preview.type == "data" then
				sequence = sequence + 1
				local dir = vim.fn.getcwd() .. "/.copydesk-fixture-preview-" .. sequence
				vim.fn.mkdir(dir, "p", 448)
				for index, row in ipairs(rows) do
					vim.fn.writefile(opts.preview.fn({ row }), dir .. "/" .. index)
				end
				opts.preview = "cat -- " .. vim.fn.shellescape(dir .. "/") .. "{1}"
			end
			return original(rows, opts)
		end
	end
end
require("copydesk").setup({})
local conversation = require("copydesk_conversation")
_G.CopydeskStatus = function()
	local text = conversation.statusline()
	return text ~= "" and ("%#" .. conversation.statusline_color() .. "#" .. text .. "%*") or ""
end
_G.CopydeskFixtureStatusline = function()
	if vim.bo.filetype == "fzf" then return "%= %{%v:lua.CopydeskStatus()%} " end
	return " %f %m %= %{%v:lua.CopydeskStatus()%}  %{&filetype}  %l:%c "
end
local root = vim.uv.fs_realpath(vim.uv.cwd())
local function target(provider, title, id, zellij)
	return { codex = true, session = { identity = { provider = provider, project = root, conversationId = id, generation = "fixture" },
		title = title, available = true, reason = "", zellij = zellij } }
end
conversation.codex_sessions = function(callback)
	local codex = target("codex", "Carrier rate changes", "codex-fixture")
	local indie = target("indie", "Shipping API review", "ship-a-001", { session = "shipping", pane = "4" })
	local other = target("indie", "Shipping API review", "ship-b-002", { session = "research", pane = "3" })
	local scenario = vim.g.copydesk_fixture_discovery
	if scenario == "none" then callback({})
	elseif scenario == "single" then callback({ indie })
	elseif scenario == "other" then callback({ codex })
	else callback({ other, codex, indie }) end
end
local retained
local attempts = 0
conversation.codex_call = function(_, method, value, callback)
	if method == "SubmitMessages" then
		retained = vim.deepcopy(value.submission)
		attempts = attempts + 1
		vim.fn.writefile({ vim.json.encode(retained) }, assert(vim.env.COPYDESK_CAPTURE_SUBMISSION))
		vim.fn.writefile({ tostring(attempts) }, vim.env.COPYDESK_CAPTURE_SUBMISSION .. ".attempts")
		local text = retained.messages[1].text
		vim.defer_fn(function()
			if text == "Reject this message." then
				callback(nil, { code = "invalid_argument", message = "Fixture rejected the input" })
			elseif text == "Lose this receipt." then
				callback(nil, { code = "unavailable", message = "Fixture lost the receipt" })
			else
				callback({ receipt = { requestId = retained.requestId, target = retained.target,
					state = "SUBMISSION_STATE_QUEUED", reason = "", responseId = "" } })
			end
		end, 2000)
	else
		assert(retained)
		callback({ receipt = { requestId = retained.requestId, target = retained.target,
			state = "SUBMISSION_STATE_ANSWERED", reason = "", responseId = "fixture-response" } })
	end
end
