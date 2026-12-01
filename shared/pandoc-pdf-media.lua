-- PDF export only. Pandoc copies each local image into the folder TeX runs in, and TeX may
-- read that folder; raw TeX in the same document can redefine \includegraphics to read
-- what it's given as text. So a local image must be a real image or PDF file, by its
-- content: anything else (a text file named as an image, say) is replaced by the image's
-- description, as Pandoc does for one it can't find. The checked bytes themselves are
-- what is typeset, under a name of their own. Remote and data: images are the
-- document's own.

-- The format a file's content shows, by its signature or, for SVG, its root element.
local function format_of(contents)
  local head = (contents or ""):sub(1, 4096)
  if head:sub(1, 8) == "\137PNG\r\n\26\n" then return "png", "image/png" end
  if head:sub(1, 3) == "\255\216\255" then return "jpg", "image/jpeg" end
  if head:sub(1, 5) == "%PDF-" then return "pdf", "application/pdf" end
  -- SVG: after a byte-order mark, an XML declaration, comments and a doctype, the root
  -- element is svg (an HTML page with an svg inside it is not one).
  local text, previous = head:gsub("^\239\187\191", ""), nil
  repeat
    previous = text
    text = text:gsub("^%s+", "")
    text = text:gsub("^<%?xml.-%?>", "")
    text = text:gsub("^<!%-%-.-%-%->", "")
    text = text:gsub("^<!DOCTYPE[^>]*>", "")
  until text == previous
  if text:match("^<svg[%s>/]") then return "svg", "image/svg+xml" end
  return nil
end

local function is_local(src)
  local scheme = (src or ""):match("^([%a][%w+.-]*):")
  -- A Windows drive letter is a path, not a scheme.
  return scheme == nil or #scheme == 1 or scheme:lower() == "file"
end

function Image(el)
  if not is_local(el.src) then return nil end
  local ok, _, contents = pcall(pandoc.mediabag.fetch, el.src)
  local extension, mime
  if ok then extension, mime = format_of(contents) end
  if not extension then return el.caption end
  local name = "pi-preview-" .. pandoc.utils.sha1(contents) .. "." .. extension
  pandoc.mediabag.insert(name, mime, contents)
  el.src = name
  return el
end
