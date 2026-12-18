-- Highlight immutable text, without reading files or enabling a global syntax mode.
local M = {}
local api = vim.api
local reset = "\27[0m"

local function visible(text)
	return vim.fn.strtrans((text:gsub("\t", "    ")))
end

-- The current colorscheme supplies semantic foregrounds and text attributes.
-- Do not paint syntax backgrounds or emit control sequences from captured text.
local function style(attributes)
	local codes = {}
	if attributes.fg then
		local color = attributes.fg
		codes[#codes + 1] = string.format("38;2;%d;%d;%d", math.floor(color / 65536),
			math.floor(color / 256) % 256, color % 256)
	elseif attributes.ctermfg then
		codes[#codes + 1] = "38;5;" .. attributes.ctermfg
	end
	for _, attr in ipairs({ { "bold", 1 }, { "italic", 3 }, { "underline", 4 }, { "strikethrough", 9 } }) do
		if attributes[attr[1]] then codes[#codes + 1] = tostring(attr[2]) end
	end
	return #codes > 0 and ("\27[" .. table.concat(codes, ";") .. "m") or ""
end

local function group_style(name)
	local ok, attrs = pcall(api.nvim_get_hl, 0, { name = name, link = false, create = false })
	return ok and style(attrs) or ""
end

function M.label(name, text)
	local prefix = group_style(name)
	return prefix .. visible(text) .. (prefix ~= "" and reset or "")
end

local function capture_style(name, lang)
	-- Neovim falls back from a language-specific capture to its generic parents.
	local prefix = group_style("@" .. name .. "." .. lang)
	while prefix == "" and name do
		prefix = group_style("@" .. name)
		name = name:match("^(.+)%.%w+$")
	end
	return prefix
end

local function colored_line(line, spans)
	if not spans or #spans == 0 then return visible(line) end
	table.sort(spans, function(a, b)
		if a.priority ~= b.priority then return a.priority < b.priority end
		return a.order < b.order
	end)
	local colors = {}
	for _, span in ipairs(spans) do
		for byte = span.first + 1, span.last do colors[byte] = span.prefix end
	end
	local output, first = {}, 1
	while first <= #line do
		local prefix, last = colors[first] or "", first + 1
		while last <= #line and (colors[last] or "") == prefix do last = last + 1 end
		output[#output + 1] = prefix .. visible(line:sub(first, last - 1)) .. (prefix ~= "" and reset or "")
		first = last
	end
	return table.concat(output)
end

local function treesitter(text, lines, filetype)
	local lang = vim.treesitter.language.get_lang(filetype) or filetype
	local parser = vim.treesitter.get_string_parser(text, lang)
	if not vim.treesitter.query.get(lang, "highlights") then return nil end
	parser:parse(true)
	local spans, styles, order = {}, {}, 0
	parser:for_each_tree(function(tree, language_tree)
		local language = language_tree:lang()
		local query = vim.treesitter.query.get(language, "highlights")
		if not query then return end
		for id, node, metadata in query:iter_captures(tree:root(), text) do
			local capture = query.captures[id]
			-- Ignore conceal/spell/internal directives: preview the actual payload.
			if capture and not capture:match("^_") and capture ~= "conceal" and capture ~= "spell" and capture ~= "nospell" then
				local key = language .. ":" .. capture
				if styles[key] == nil then styles[key] = capture_style(capture, language) end
				local prefix = styles[key]
				if prefix ~= "" then
					local meta = metadata[id] or {}
					local range = vim.treesitter.get_range(node, text, meta)
					local sr, sc, er, ec = range[1], range[2], range[4], range[5]
					order = order + 1
					local priority = tonumber(meta.priority or metadata.priority) or 100
					for row = sr, math.min(er, #lines - 1) do
						local first = row == sr and sc or 0
						local last = row == er and ec or #lines[row + 1]
						last = math.min(last, #lines[row + 1])
						if last > first then
							spans[row + 1] = spans[row + 1] or {}
							table.insert(spans[row + 1], { first = first, last = last, prefix = prefix,
								priority = priority, order = order })
						end
					end
				end
			end
		end
	end)
	local output = {}
	for row, line in ipairs(lines) do output[row] = colored_line(line, spans[row]) end
	return output
end

-- Fall back to Neovim's bundled Vim syntax definitions when no Tree-sitter
-- grammar/query is installed (e.g. a clean Neovim install with TypeScript).
local function vim_syntax(lines, filetype)
	if not filetype:match("^[%w_.-]+$") then return nil end
	local buffer = api.nvim_create_buf(false, true)
	local ok, output = pcall(function()
		api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
		vim.bo[buffer].modeline = false
		vim.bo[buffer].swapfile = false
		return api.nvim_buf_call(buffer, function()
			-- Source the already-installed syntax definition, not text or a path
			-- supplied by the message. The buffer has no filename or filetype hooks.
			vim.cmd("silent! noautocmd runtime! syntax/" .. filetype .. ".vim")
			if not vim.b.current_syntax then return nil end
			vim.cmd("syntax sync fromstart")
			local result, styles = {}, {}
			local limit = vim.bo[buffer].synmaxcol
			for row, line in ipairs(lines) do
				local chunks, start, previous = {}, 1, nil
				local col = 1
				while col <= #line do
					local id = (limit == 0 or col <= limit) and vim.fn.synID(row, col, 1) or 0
					if styles[id] == nil then
						local resolved = id ~= 0 and vim.fn.synIDtrans(id) or 0
						local attrs = resolved ~= 0 and api.nvim_get_hl(0, { id = resolved, link = false }) or {}
						styles[id] = style(attrs)
					end
					local prefix = styles[id]
					if previous ~= nil and prefix ~= previous then
						chunks[#chunks + 1] = previous .. visible(line:sub(start, col - 1)) .. (previous ~= "" and reset or "")
						start = col
					end
					previous = prefix
					-- synID columns are byte offsets. Skip UTF-8 continuation bytes
					-- so a color boundary never splits a multibyte character.
					col = col + 1
					while col <= #line and line:byte(col) >= 0x80 and line:byte(col) < 0xc0 do col = col + 1 end
				end
				local prefix = previous or ""
				chunks[#chunks + 1] = prefix .. visible(line:sub(start)) .. (prefix ~= "" and reset or "")
				result[row] = table.concat(chunks)
			end
			return result
		end)
	end)
	api.nvim_buf_delete(buffer, { force = true })
	return ok and output or nil
end

function M.highlight(text, filetype)
	local lines = vim.split(text, "\n", { plain = true })
	-- Every accepted submission is <= 1 MiB; still display oversized local
	-- drafts without running an unbounded highlighter over unvalidated input.
	if type(filetype) == "string" and filetype:match("^[%w_.-]+$") and #text <= 1024 * 1024 then
		local ok, result = pcall(treesitter, text, lines, filetype)
		if ok and result then return result end
		result = vim_syntax(lines, filetype)
		if result then return result end
	end
	return vim.tbl_map(visible, lines)
end

local function filetype(path)
	local ok, ft = pcall(vim.filetype.match, { filename = path })
	return ok and ft or nil
end

function M.source(text, path)
	return M.highlight(text, filetype(path))
end

-- Highlight fenced snippets as source even if their grammar is absent from
-- Neovim's Markdown injections. Keep the complete Markdown delimiters visible.
function M.message(text)
	local output = M.highlight(text, "markdown")
	local lines = vim.split(text, "\n", { plain = true })
	local fence, language, start
	for row, line in ipairs(lines) do
		local indent, marker, info = line:match("^(%s*)([`~]+)%s*([^%s`~]*)")
		if not fence and marker and #indent <= 3 and #marker >= 3 and marker == marker:sub(1, 1):rep(#marker) then
			fence, language, start = marker, info, row + 1
		elseif fence and marker and #indent <= 3 and #marker >= #fence
			and marker == fence:sub(1, 1):rep(#marker) and line:match("^%s*[`~]+%s*$") then
			if language:match("^[%w_+.-]+$") and start < row then
				local content = table.concat(lines, "\n", start, row - 1)
				local ft = filetype("preview." .. language) or language
				for offset, highlighted in ipairs(M.highlight(content, ft)) do output[start + offset - 1] = highlighted end
			end
			fence, language, start = nil, nil, nil
		end
	end
	return output
end

return M
