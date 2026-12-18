-- Picker row colors and native scratch-buffer syntax.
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

-- Only source filenames and known runtime syntax names determine highlighting.
function M.filetype(path)
	local ok, ft = pcall(vim.filetype.match, { filename = path })
	return ok and ft and ft:match("^[%w_]+$") and ft or nil
end

-- Discover fenced code languages without mutating the message or opening a file.
function M.fences(lines)
	local fence, languages = nil, {}
	for _, line in ipairs(lines) do
		local indent, marker, info = line:match("^(%s*)([`~]+)%s*([^%s`~]*)")
		if not fence and marker and #indent <= 3 and #marker >= 3 and marker == marker:sub(1, 1):rep(#marker) then
			fence = marker
			if info:match("^[%w_]+$") then
				local ft = M.filetype("preview." .. info) or info
				languages[info] = ft
			end
		elseif fence and marker and #indent <= 3 and #marker >= #fence
			and marker == fence:sub(1, 1):rep(#marker) and line:match("^%s*[`~]+%s*$") then
			fence = nil
		end
	end
	return fence, languages
end

-- Let FZF-Lua attach native Tree-sitter or Vim syntax to its own preview buffer.
-- If an embedded grammar is missing, use the bundled Markdown syntax with
-- language includes instead, so clean editors still highlight code fences.
function M.native_syntax(native, renderer, entry)
	if not entry.languages or not next(entry.languages) then
		return native.do_syntax(renderer, entry)
	end
	local missing, fenced = false, {}
	for name, ft in pairs(entry.languages) do
		local lang = vim.treesitter.language.get_lang(ft) or ft
		if not pcall(vim.treesitter.get_string_parser, "", lang) then missing = true end
		if #api.nvim_get_runtime_file("syntax/" .. ft .. ".vim", false) > 0 then
			table.insert(fenced, name == ft and ft or name .. "=" .. ft)
		end
	end
	if not missing and pcall(vim.treesitter.get_string_parser, "", "markdown") then
		return native.do_syntax(renderer, entry)
	end
	local previous, treesitter = vim.g.markdown_fenced_languages, renderer.treesitter
	renderer.treesitter = { enabled = false }
	vim.g.markdown_fenced_languages = fenced
	local ok, err = pcall(native.do_syntax, renderer, entry)
	renderer.treesitter, vim.g.markdown_fenced_languages = treesitter, previous
	if not ok then error(err) end
end

return M
