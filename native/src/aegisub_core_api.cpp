// Aegisub Web —— WASM 核心 C ABI 实现
//
// 实现 wasm/aegisub_core_api.h 定义的稳定 C ABI，把 Aegisub 的 wx-free 文档核心
// （AssFile / AssParser / AssDialogue / AssStyle）暴露给 Web Worker。
//
// 设计约定（与 src/core/types.ts 保持一致，保证 Worker 协议不变）：
//   - state_json 返回的结构 == TS 的 CoreState（document/canUndo/canRedo/undoLabel/redoLabel/runtime）
//   - apply_json 接受的命令 == TS 的 CoreCommand[]
//   - 撤销为整文件快照（与 Aegisub AssFile::Commit 的 push 语义一致，也便于 Worker 用）
//
// 隔离验证 C ABI：用 node 直接加载 wasm 产物（-sENVIRONMENT 含 node）调
// _aegisub_document_state_json，可跳过 UI 层快速定位问题在前端还是核心。

#include "../../wasm/aegisub_core_api.h"

// Aegisub 文档模型
#include "ass_file.h"
#include "ass_parser.h"
#include "ass_dialogue.h"
#include "ass_style.h"
// ass_override.h 无 include guard，由 ass_dialogue.h 一并引入（勿重复包含）
#include "ass_attachment.h"
#include "ass_entry.h"
#include "ass_info.h"

#include <libaegisub/ass/time.h>
#include <libaegisub/ass/uuencode.h>
#include <libaegisub/cajun/elements.h>
#include <libaegisub/cajun/reader.h>
#include <libaegisub/cajun/writer.h>
#include <libaegisub/json.h>
#include <libaegisub/of_type_adaptor.h>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <regex>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

// ---------------------------------------------------------------------------
// 文档状态
// ---------------------------------------------------------------------------

/// 单条撤销条目（对齐 subs_controller.cpp:UndoInfo：文档快照 + 描述 + 选中/活动行 + 文本选区）。
/// 行 id 用 AssDialogue::Id（快照拷贝保留 id，可跨版本定位等价行——ass_dialogue.h 注释语义）
struct UndoEntry {
	std::unique_ptr<AssFile> file;
	std::string label;
	std::vector<int> selected;  // 选中行 id
	int active = -1;            // 活动行 id，-1 表示无
	// 编辑框文本选区（UndoInfo pos/sel_start/sel_end）：由 UI 实时上报修订，
	// Undo/Redo 后由 UI 按恢复值 setSelectionRange（源码 Apply 的 SetInsertionPoint/SetSelection）
	int text_pos = 0;
	int text_sel_start = 0;
	int text_sel_end = 0;
};

/// 未知段（不参与 AssFile 模型，但与 TS parseAss 一致地保存/回写）
struct RawSection {
	std::string name;
	std::vector<std::string> lines;
};

struct AegisubDocument {
	std::unique_ptr<AssFile> file;
	std::vector<UndoEntry> undo_stack;
	std::vector<UndoEntry> redo_stack;
	int revision = 0;
	std::string format = "ass";
	std::string source_name = "untitled.ass";
	/// [Fonts]/[Graphics]/... 之外的未知段原样保留（Web 侧要求不丢未知数据）
	std::vector<RawSection> passthrough_sections;
	// --- 撤销栈语义对齐 subs_controller.cpp ---
	// 栈结构：栈底为初始状态、栈顶为当前状态（源码 OnCommit 在提交后快照入栈）；
	// Undo 要求栈内 >1 个条目（subs_controller.cpp:undo_stack.size() <= 1 直接返回）。
	bool coalescable = false;      // 相邻提交合并资格（调用方 amend + redo 空 + 保存后失效）
	int undo_depth = 50;           // Limits/Undo Levels（下限 2 在入栈时钳制）
};

std::string g_last_error;

void set_error(std::string const& msg) { g_last_error = msg; }

std::vector<std::string> split_lines(std::string_view text);

bool is_srt_name(std::string const& name) {
	return name.size() >= 4 &&
	       (name.compare(name.size() - 4, 4, ".srt") == 0 || name.compare(name.size() - 4, 4, ".SRT") == 0);
}

bool is_ssa_name(std::string const& name) {
	return name.size() >= 4 &&
	       (name.compare(name.size() - 4, 4, ".ssa") == 0 || name.compare(name.size() - 4, 4, ".SSA") == 0);
}

std::string trim_ascii(std::string const& value) {
	size_t begin = 0;
	while (begin < value.size() && std::isspace(static_cast<unsigned char>(value[begin]))) ++begin;
	size_t end = value.size();
	while (end > begin && std::isspace(static_cast<unsigned char>(value[end - 1]))) --end;
	return value.substr(begin, end - begin);
}

bool is_known_section(std::string const& name) {
	static const char* known[] = {
		"Script Info", "V4+ Styles", "V4 Styles", "Events", "Fonts", "Graphics",
		"Aegisub Extradata", "Aegisub Project Garbage"
	};
	for (auto const* item : known)
		if (name == item) return true;
	return false;
}

/// 扫描未知段（ass_parser.cpp 会丢弃，Web 侧选择原样保留）
std::vector<RawSection> scan_unknown_sections(std::string_view text) {
	std::vector<RawSection> sections;
	RawSection current;
	bool active = false;
	for (auto const& line : split_lines(text)) {
		std::string trimmed = trim_ascii(line);
		if (trimmed.size() >= 2 && trimmed.front() == '[' && trimmed.back() == ']') {
			if (active) sections.push_back(std::move(current));
			std::string name = trimmed.substr(1, trimmed.size() - 2);
			active = !is_known_section(name);
			current = RawSection{name, {}};
			continue;
		}
		if (active) current.lines.push_back(line);
	}
	if (active) sections.push_back(std::move(current));
	return sections;
}

// ---------------------------------------------------------------------------
// JSON 工具（cajun：用隐式转换访问，不用 AsXxx()）
//
// 注意：cajun 的隐式转换在类型不匹配时抛 json::Exception("Bad cast")，而 wasm
// 构建未启用 C++ 异常——throw 会 abort 整个模块（try/catch 一并失效，模块此后
// 不可用）。JS 侧数字不区分整数/浮点（JSON.stringify(48) == "48" 会被解析成
// Integer、48.5 才是 Double），所以必须按实际类型取值。这里统一先用
// ConstVisitor 判定类型再取，全程不抛异常。
// ---------------------------------------------------------------------------

struct JsonProbe final : json::ConstVisitor {
	enum class Kind { Null, Boolean, Integer, Double, String, Array, Object };
	Kind kind = Kind::Null;
	bool boolean = false;
	int64_t integer = 0;
	double number = 0;
	std::string string;

	void Visit(json::Null const&) override { kind = Kind::Null; }
	void Visit(bool value) override { kind = Kind::Boolean; boolean = value; }
	void Visit(int64_t value) override { kind = Kind::Integer; integer = value; }
	void Visit(double value) override { kind = Kind::Double; number = value; }
	void Visit(json::String const& value) override { kind = Kind::String; string = value; }
	void Visit(json::Array const&) override { kind = Kind::Array; }
	void Visit(json::Object const&) override { kind = Kind::Object; }
};

JsonProbe probe_json(json::UnknownElement const& el) {
	JsonProbe result;
	el.Accept(result);
	return result;
}

/// 类型确定后的安全取用（类型不匹配返回 nullptr，绝不抛异常）
json::Object const* as_object(json::UnknownElement const& el) {
	if (probe_json(el).kind != JsonProbe::Kind::Object) return nullptr;
	return &static_cast<json::Object const&>(el);
}

std::string json_str(json::UnknownElement const& el) {
	JsonProbe const p = probe_json(el);
	switch (p.kind) {
		case JsonProbe::Kind::String: return p.string;
		case JsonProbe::Kind::Integer: return std::to_string(p.integer);
		case JsonProbe::Kind::Double: return std::to_string(p.number);
		case JsonProbe::Kind::Boolean: return p.boolean ? "true" : "false";
		default: return "";
	}
}

int json_int(json::UnknownElement const& el) {
	JsonProbe const p = probe_json(el);
	switch (p.kind) {
		case JsonProbe::Kind::Integer: return static_cast<int>(p.integer);
		case JsonProbe::Kind::Double: return static_cast<int>(p.number);
		case JsonProbe::Kind::Boolean: return p.boolean ? 1 : 0;
		default: return 0;
	}
}

double json_double(json::UnknownElement const& el) {
	JsonProbe const p = probe_json(el);
	switch (p.kind) {
		case JsonProbe::Kind::Double: return p.number;
		case JsonProbe::Kind::Integer: return static_cast<double>(p.integer);
		default: return 0;
	}
}

bool json_bool(json::UnknownElement const& el) {
	JsonProbe const p = probe_json(el);
	switch (p.kind) {
		case JsonProbe::Kind::Boolean: return p.boolean;
		case JsonProbe::Kind::Integer: return p.integer != 0;
		default: return false;
	}
}

std::string obj_get(json::UnknownElement const& el, char const* key) {
	json::Object const* obj = as_object(el);
	if (!obj) return "";
	auto it = obj->find(key);
	if (it == obj->end()) return "";
	return json_str(it->second);
}

/// Object 重载：避免 json::UnknownElement(Object) 按值形参复制 Object（UnknownElement 仅可 move）
std::string obj_get(json::Object const& obj, char const* key) {
	auto it = obj.find(key);
	if (it == obj.end()) return "";
	return json_str(it->second);
}

int obj_int(json::UnknownElement const& el, char const* key) {
	json::Object const* obj = as_object(el);
	if (!obj) return 0;
	auto it = obj->find(key);
	if (it == obj->end()) return 0;
	return json_int(it->second);
}

// ---------------------------------------------------------------------------
// 基础文档操作
// ---------------------------------------------------------------------------

/// 深拷贝文档，并保持对白行的 Id 不变。
///
/// 陷阱：AssFile 的拷贝构造对每行执行 `new AssDialogue(e)`，而
/// AssDialogue 的拷贝构造会分配**新的 Id**（ass_dialogue.cpp:57
/// `Id = ++next_id`），这与 ass_dialogue.h 里「Undo/Redo 用的副本保留
/// 唯一 Id，以便在不同版本中定位等价行」的约定相悖。
/// 上游 UndoInfo 存的是 `std::vector<AssDialogueBase>`（Id 属于基类，
/// 随切片一起复制），Apply 时再用 `AssDialogue(AssDialogueBase const&)`
/// 重建——该构造函数不重发 Id。这里等价处理：拷贝后按位置把 Id 还原。
std::unique_ptr<AssFile> clone_file(AssFile const& src) {
	auto out = std::make_unique<AssFile>(src);
	// AssFile 拷贝构造不含 ProjectProperties（上游由 ProjectContext 单独持有），撤销快照需自行复制
	out->Properties = src.Properties;
	auto src_it = src.Events.begin();
	auto dst_it = out->Events.begin();
	for (; src_it != src.Events.end() && dst_it != out->Events.end(); ++src_it, ++dst_it)
		dst_it->Id = src_it->Id;
	return out;
}

/// 以当前文档 + 栈顶条目的选中/活动行/文本选区建立新撤销条目
/// （源码 OnCommit 用提交时的当前选中集与文本选区初始化 UndoInfo，此后持续修订栈顶）
UndoEntry make_entry(AegisubDocument const& doc, std::string const& label) {
	UndoEntry entry;
	entry.file = clone_file(*doc.file);
	entry.label = label;
	if (!doc.undo_stack.empty()) {
		const UndoEntry& top = doc.undo_stack.back();
		entry.selected = top.selected;
		entry.active = top.active;
		entry.text_pos = top.text_pos;
		entry.text_sel_start = top.text_sel_start;
		entry.text_sel_end = top.text_sel_end;
	}
	return entry;
}

void create_default_document(AssFile& file) {
	// 与 AssFile::LoadDefault 等效但避开 OPT_GET（options 依赖）
	file.Info.emplace_back("Title", "Default Aegisub file");
	file.Info.emplace_back("ScriptType", "v4.00+");
	file.Info.emplace_back("WrapStyle", "0");
	file.Info.emplace_back("ScaledBorderAndShadow", "yes");
	file.Info.emplace_back("PlayResX", "1920");
	file.Info.emplace_back("PlayResY", "1080");
	file.Styles.push_back(*new AssStyle);
	// 默认行带演示文本（对齐 TS 侧 defaults.ts createDocument，上游 AssDialogue 默认为空）。
	// Events 是 boost::intrusive::list（auto_unlink hook）：必须堆分配入链，
	// 栈对象函数返回即析构，链表钩子悬空 → Events 遍历为 UB（表现为无行）。
	// 调试特征：悬空后表现为"遍历为空"而非崩溃，别被"列表为什么空了"误导
	auto* line = new AssDialogue;
	line->Text = "Welcome to Aegisub Web";
	file.Events.push_back(*line);
}

// ---------------------------------------------------------------------------
// 文件解析
// ---------------------------------------------------------------------------

std::vector<std::string> split_lines(std::string_view text) {
	std::vector<std::string> lines;
	size_t start = 0;
	while (start < text.size()) {
		size_t end = text.find('\n', start);
		if (end == std::string_view::npos) end = text.size();
		std::string line(text.substr(start, end - start));
		if (!line.empty() && line.back() == '\r') line.pop_back();
		lines.push_back(std::move(line));
		start = end + 1;
	}
	return lines;
}

bool parse_ass(AegisubDocument& doc, std::string_view text) {
	int version = 1;
	if (doc.source_name.size() >= 4 &&
	    (doc.source_name.compare(doc.source_name.size() - 4, 4, ".ssa") == 0 ||
	     doc.source_name.compare(doc.source_name.size() - 4, 4, ".SSA") == 0))
		version = 0;

	AssParser parser(doc.file.get(), version);
	for (auto const& line : split_lines(text)) parser.AddLine(line);
	return true;
}

// 简单 SRT 解析：按空行分块，每块为 序号 / 时间行 / 文本
bool parse_srt(AegisubDocument& doc, std::string_view text) {
	auto lines = split_lines(text);
	auto parse_time = [](std::string const& s) -> int {
		int h = 0, m = 0, sec = 0, ms = 0;
		if (sscanf(s.c_str(), "%d:%d:%d,%d", &h, &m, &sec, &ms) < 3) {
			if (sscanf(s.c_str(), "%d:%d:%d", &h, &m, &sec) < 3) return 0;
		}
		return ((h * 60 + m) * 60 + sec) * 1000 + ms;
	};

	size_t i = 0;
	while (i < lines.size()) {
		while (i < lines.size() && lines[i].empty()) ++i;
		if (i >= lines.size()) break;
		// 序号行（可忽略）
		if (lines[i].find("-->") == std::string::npos) ++i;
		if (i >= lines.size() || lines[i].find("-->") == std::string::npos) break;

		std::string const& time_line = lines[i++];
		auto arrow = time_line.find("-->");
		if (arrow == std::string::npos) break;
		int start_ms = parse_time(time_line.substr(0, arrow));
		int end_ms = parse_time(time_line.substr(arrow + 3));

		std::string text_buf;
		while (i < lines.size() && !lines[i].empty()) {
			if (!text_buf.empty()) text_buf += "\\N";
			text_buf += lines[i++];
		}
		AssDialogue d;
		d.Start = agi::Time(start_ms);
		d.End = agi::Time(end_ms);
		d.Text = boost::flyweight<std::string>(std::move(text_buf));
		doc.file->Events.push_back(*new AssDialogue(d));
	}
	return true;
}

// ---------------------------------------------------------------------------
// base64 / 附件
// ---------------------------------------------------------------------------

std::string base64_encode(const unsigned char* data, size_t size) {
	static const char table[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	std::string out;
	out.reserve((size + 2) / 3 * 4);
	for (size_t i = 0; i < size; i += 3) {
		unsigned a = data[i];
		unsigned b = i + 1 < size ? data[i + 1] : 0;
		unsigned c = i + 2 < size ? data[i + 2] : 0;
		out += table[a >> 2];
		out += table[((a & 0x03) << 4) | (b >> 4)];
		out += i + 1 < size ? table[((b & 0x0f) << 2) | (c >> 6)] : '=';
		out += i + 2 < size ? table[c & 0x3f] : '=';
	}
	return out;
}

std::vector<unsigned char> base64_decode(std::string const& input) {
	auto value = [](char c) -> int {
		if (c >= 'A' && c <= 'Z') return c - 'A';
		if (c >= 'a' && c <= 'z') return c - 'a' + 26;
		if (c >= '0' && c <= '9') return c - '0' + 52;
		if (c == '+') return 62;
		if (c == '/') return 63;
		return -1;
	};
	std::vector<unsigned char> out;
	int buffer = 0;
	int bits = 0;
	for (char c : input) {
		int digit = value(c);
		if (digit < 0) continue;
		buffer = (buffer << 6) | digit;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out.push_back(static_cast<unsigned char>((buffer >> bits) & 0xff));
		}
	}
	return out;
}

std::vector<char> attachment_raw(AssAttachment const& attachment) {
	std::string const& data = attachment.GetEntryData();
	size_t newline = data.find('\n');
	std::string body = newline == std::string::npos ? std::string() : data.substr(newline + 1);
	return agi::ass::UUDecode(body);
}

std::string attachment_entry_data(std::string const& name, bool font, std::vector<unsigned char> const& raw) {
	std::string data = font ? "fontname: " + name : "filename: " + name;
	data += "\r\n";
	std::string body(raw.begin(), raw.end());
	data += agi::ass::UUEncode(body);
	return data;
}

bool same_attachment(AssAttachment const& attachment, std::string const& name, bool font) {
	std::string left = attachment.GetFileName(true);
	std::string right = name;
	std::transform(left.begin(), left.end(), left.begin(), [](unsigned char c) { return std::tolower(c); });
	std::transform(right.begin(), right.end(), right.begin(), [](unsigned char c) { return std::tolower(c); });
	bool is_font = attachment.Group() == AssEntryGroup::FONT;
	return left == right && is_font == font;
}

json::Array attachments_to_json(AssFile const& file) {
	json::Array items;
	for (auto const& attachment : file.Attachments) {
		json::Object item;
		item["name"] = attachment.GetFileName(true);
		item["group"] = attachment.Group() == AssEntryGroup::FONT ? "font" : "graphic";
		auto raw = attachment_raw(attachment);
		item["data"] = base64_encode(reinterpret_cast<unsigned char const*>(raw.data()), raw.size());
		items.push_back(std::move(item));
	}
	return items;
}

json::Array extradata_to_json(AssFile const& file) {
	json::Array items;
	for (auto const& entry : file.Extradata) {
		json::Object item;
		item["id"] = static_cast<int64_t>(entry.id);
		item["key"] = entry.key;
		item["value"] = entry.value;
		items.push_back(std::move(item));
	}
	return items;
}

json::Object properties_to_json(ProjectProperties const& properties) {
	json::Object out;
	out["automationScripts"] = properties.automation_scripts;
	out["exportFilters"] = properties.export_filters;
	out["exportEncoding"] = properties.export_encoding;
	out["styleStorage"] = properties.style_storage;
	out["audioFile"] = properties.audio_file;
	out["videoFile"] = properties.video_file;
	out["timecodesFile"] = properties.timecodes_file;
	out["keyframesFile"] = properties.keyframes_file;
	json::Object settings;
	for (auto const& [key, value] : properties.automation_settings) settings[key] = value;
	out["automationSettings"] = std::move(settings);
	out["videoZoom"] = properties.video_zoom;
	out["arValue"] = properties.ar_value;
	out["scrollPosition"] = static_cast<int64_t>(properties.scroll_position);
	out["activeRow"] = static_cast<int64_t>(properties.active_row);
	out["arMode"] = static_cast<int64_t>(properties.ar_mode);
	out["videoPosition"] = static_cast<int64_t>(properties.video_position);
	return out;
}

// ---------------------------------------------------------------------------
// JSON 投影（对齐 TS 的 SubtitleStyle / SubtitleCue / SubtitleDocument）
// ---------------------------------------------------------------------------

std::string ass_color_str(agi::Color const& c) {
	// 样式行颜色格式：&HAABBGGRR
	char buf[16];
	snprintf(buf, sizeof(buf), "&H%02X%02X%02X%02X", c.a, c.b, c.g, c.r);
	return buf;
}

json::Object style_to_json(AssStyle const& s) {
	json::Object o;
	o["id"] = s.name;
	o["name"] = s.name;
	o["fontName"] = s.font;
	o["fontSize"] = s.fontsize;
	o["primaryColor"] = ass_color_str(s.primary);
	o["secondaryColor"] = ass_color_str(s.secondary);
	o["outlineColor"] = ass_color_str(s.outline);
	o["backColor"] = ass_color_str(s.shadow);
	o["bold"] = s.bold;
	o["italic"] = s.italic;
	o["underline"] = s.underline;
	o["strikeout"] = s.strikeout;
	o["scaleX"] = s.scalex;
	o["scaleY"] = s.scaley;
	o["spacing"] = s.spacing;
	o["angle"] = s.angle;
	o["borderStyle"] = s.borderstyle;
	o["outline"] = s.outline_w;
	o["shadow"] = s.shadow_w;
	o["alignment"] = s.alignment;
	o["marginL"] = s.Margin[0];
	o["marginR"] = s.Margin[1];
	o["marginV"] = s.Margin[2];
	o["encoding"] = s.encoding;
	json::Object values;
	values["Name"] = s.name;
	values["Fontname"] = s.font;
	values["Fontsize"] = std::to_string(s.fontsize);
	values["PrimaryColour"] = ass_color_str(s.primary);
	values["SecondaryColour"] = ass_color_str(s.secondary);
	values["OutlineColour"] = ass_color_str(s.outline);
	values["BackColour"] = ass_color_str(s.shadow);
	values["Bold"] = s.bold ? "-1" : "0";
	values["Italic"] = s.italic ? "-1" : "0";
	values["Underline"] = s.underline ? "-1" : "0";
	values["StrikeOut"] = s.strikeout ? "-1" : "0";
	values["ScaleX"] = std::to_string(s.scalex);
	values["ScaleY"] = std::to_string(s.scaley);
	values["Spacing"] = std::to_string(s.spacing);
	values["Angle"] = std::to_string(s.angle);
	values["BorderStyle"] = std::to_string(s.borderstyle);
	values["Outline"] = std::to_string(s.outline_w);
	values["Shadow"] = std::to_string(s.shadow_w);
	values["Alignment"] = std::to_string(s.alignment);
	values["MarginL"] = std::to_string(s.Margin[0]);
	values["MarginR"] = std::to_string(s.Margin[1]);
	values["MarginV"] = std::to_string(s.Margin[2]);
	values["Encoding"] = std::to_string(s.encoding);
	o["values"] = std::move(values);
	return o;
}

json::Object cue_to_json(AssDialogue const& d) {
	json::Object o;
	o["id"] = std::to_string(d.Id);
	o["layer"] = d.Layer;
	o["startMs"] = static_cast<double>(static_cast<int>(d.Start));
	o["endMs"] = static_cast<double>(static_cast<int>(d.End));
	o["style"] = d.Style.get();
	o["actor"] = d.Actor.get();
	o["marginL"] = d.Margin[0];
	o["marginR"] = d.Margin[1];
	o["marginV"] = d.Margin[2];
	o["effect"] = d.Effect.get();
	o["text"] = d.Text.get();
	o["comment"] = d.Comment;
	json::Object extra;
	extra["Layer"] = std::to_string(d.Layer);
	extra["Start"] = d.Start.GetAssFormatted();
	extra["End"] = d.End.GetAssFormatted();
	extra["Style"] = d.Style.get();
	extra["Name"] = d.Actor.get();
	extra["MarginL"] = std::to_string(d.Margin[0]);
	extra["MarginR"] = std::to_string(d.Margin[1]);
	extra["MarginV"] = std::to_string(d.Margin[2]);
	extra["Effect"] = d.Effect.get();
	extra["Text"] = d.Text.get();
	o["extra"] = std::move(extra);
	return o;
}

json::Object document_to_json(AegisubDocument const& doc) {
	json::Object script_info;
	for (auto const& info : doc.file->Info)
		script_info[std::string(info.Key())] = std::string(info.Value());

	json::Array styles;
	for (auto const& style : doc.file->Styles) styles.push_back(style_to_json(style));

	json::Array cues;
	for (auto const& cue : doc.file->Events) cues.push_back(cue_to_json(cue));

	json::Array passthrough;
	for (auto const& section : doc.passthrough_sections) {
		json::Object entry;
		entry["name"] = section.name;
		json::Array lines;
		for (auto const& line : section.lines) lines.push_back(line);
		entry["lines"] = std::move(lines);
		passthrough.push_back(std::move(entry));
	}

	json::Object document;
	document["format"] = doc.format;
	document["sourceName"] = doc.source_name;
	document["revision"] = doc.revision;
	document["scriptInfo"] = std::move(script_info);
	document["styles"] = std::move(styles);
	document["cues"] = std::move(cues);
	document["passthroughSections"] = std::move(passthrough);
	document["attachments"] = attachments_to_json(*doc.file);
	document["extradata"] = extradata_to_json(*doc.file);
	document["properties"] = properties_to_json(doc.file->Properties);
	json::Object state;
	state["document"] = std::move(document);
	// 栈底为初始状态：只有存在可撤销提交（>1 条目）时才可撤销
	state["canUndo"] = doc.undo_stack.size() > 1;
	state["canRedo"] = !doc.redo_stack.empty();
	state["undoLabel"] = doc.undo_stack.empty() ? "" : doc.undo_stack.back().label;
	state["redoLabel"] = doc.redo_stack.empty() ? "" : doc.redo_stack.back().label;
	// 选中/活动行随撤销恢复（subs_controller.cpp:Apply → SetSelectionAndActive）
	json::Array selected;
	if (!doc.undo_stack.empty()) {
		for (int id : doc.undo_stack.back().selected) selected.push_back(std::to_string(id));
		if (doc.undo_stack.back().active >= 0)
			state["activeId"] = std::to_string(doc.undo_stack.back().active);
	}
	state["selected"] = std::move(selected);
	if (state.find("activeId") == state.end()) state["activeId"] = json::Null();
	// 编辑框文本选区随撤销恢复（subs_controller.cpp:Apply → SetInsertionPoint/SetSelection），
	// UI 在 undo/redo 后按此恢复 textarea 选区与光标
	json::Object text_selection;
	text_selection["pos"] = static_cast<int64_t>(doc.undo_stack.empty() ? 0 : doc.undo_stack.back().text_pos);
	text_selection["start"] = static_cast<int64_t>(doc.undo_stack.empty() ? 0 : doc.undo_stack.back().text_sel_start);
	text_selection["end"] = static_cast<int64_t>(doc.undo_stack.empty() ? 0 : doc.undo_stack.back().text_sel_end);
	state["textSelection"] = std::move(text_selection);
	state["runtime"] = "wasm";
	return state;
}

std::string json_to_string(json::UnknownElement const& el) {
	std::ostringstream ss;
	agi::JsonWriter::Write(el, ss);
	return ss.str();
}

// ---------------------------------------------------------------------------
// 命令应用（对齐 TS 的 CoreCommand[]）
// ---------------------------------------------------------------------------

AssDialogue* find_cue(AssFile& file, std::string const& id) {
	for (auto& cue : file.Events)
		if (std::to_string(cue.Id) == id) return &cue;
	return nullptr;
}

AssStyle* find_style(AssFile& file, std::string const& name) {
	for (auto& style : file.Styles)
		if (style.name == name) return &style;
	return nullptr;
}

void apply_update_cue(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string id = obj_get(cmd, "id");
	AssDialogue* cue = find_cue(*doc.file, id);
	if (!cue) return;
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto patch_it = cmd_obj.find("patch");
		if (patch_it == cmd_obj.end()) return;
		json::Object const& p = static_cast<json::Object const&>(patch_it->second);
		for (auto const& [key, value] : p) {
			if (key == "layer") cue->Layer = json_int(value);
			else if (key == "startMs") cue->Start = agi::Time(json_int(value));
			else if (key == "endMs") cue->End = agi::Time(json_int(value));
			else if (key == "style") cue->Style = boost::flyweight<std::string>(json_str(value));
			else if (key == "actor") cue->Actor = boost::flyweight<std::string>(json_str(value));
			else if (key == "marginL") cue->Margin[0] = json_int(value);
			else if (key == "marginR") cue->Margin[1] = json_int(value);
			else if (key == "marginV") cue->Margin[2] = json_int(value);
			else if (key == "effect") cue->Effect = boost::flyweight<std::string>(json_str(value));
			else if (key == "text") cue->Text = boost::flyweight<std::string>(json_str(value));
			else if (key == "comment") cue->Comment = json_bool(value);
		}
	} catch (...) {}
}

void apply_add_cue(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string after_id = obj_get(cmd, "afterId");
	std::string before_id = obj_get(cmd, "beforeId");

	AssDialogue base;
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto cue_it = cmd_obj.find("cue");
		if (cue_it != cmd_obj.end()) {
			json::Object const& c = static_cast<json::Object const&>(cue_it->second);
			auto set = [&](char const* k, auto fn) {
				auto found = c.find(k);
				if (found != c.end()) fn(found->second);
			};
			set("layer", [&](json::UnknownElement const& v) { base.Layer = json_int(v); });
			set("startMs", [&](json::UnknownElement const& v) { base.Start = agi::Time(json_int(v)); });
			set("endMs", [&](json::UnknownElement const& v) { base.End = agi::Time(json_int(v)); });
			set("style", [&](json::UnknownElement const& v) { base.Style = boost::flyweight<std::string>(json_str(v)); });
			set("actor", [&](json::UnknownElement const& v) { base.Actor = boost::flyweight<std::string>(json_str(v)); });
			set("text", [&](json::UnknownElement const& v) { base.Text = boost::flyweight<std::string>(json_str(v)); });
		}
	} catch (...) {}

	auto* entry = new AssDialogue(base);
	if (!before_id.empty()) {
		for (auto it = doc.file->Events.begin(); it != doc.file->Events.end(); ++it)
			if (std::to_string(it->Id) == before_id) {
				doc.file->Events.insert(it, *entry);
				return;
			}
	} else if (!after_id.empty()) {
		for (auto it = doc.file->Events.begin(); it != doc.file->Events.end(); ++it)
			if (std::to_string(it->Id) == after_id) {
				doc.file->Events.insert(std::next(it), *entry);
				return;
			}
	}
	doc.file->Events.push_back(*entry);
}

void apply_delete_cues(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto ids_it = cmd_obj.find("ids");
		if (ids_it == cmd_obj.end()) return;
		json::Array const& ids = static_cast<json::Array const&>(ids_it->second);
		for (auto const& id_el : ids) {
			std::string id = json_str(id_el);
			for (auto it = doc.file->Events.begin(); it != doc.file->Events.end(); ++it)
				if (std::to_string(it->Id) == id) {
					doc.file->Events.erase_and_dispose(it, [](AssDialogue* e) { delete e; });
					break;
				}
		}
		if (doc.file->Events.empty()) doc.file->Events.push_back(*new AssDialogue);
	} catch (...) {}
}

void apply_duplicate_cues(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto ids_it = cmd_obj.find("ids");
		if (ids_it == cmd_obj.end()) return;
		json::Array const& ids = static_cast<json::Array const&>(ids_it->second);
		std::vector<AssDialogue*> to_copy;
		for (auto& cue : doc.file->Events)
			for (auto const& id_el : ids)
				if (std::to_string(cue.Id) == json_str(id_el)) {
					to_copy.push_back(&cue);
					break;
				}
		for (AssDialogue* src : to_copy) {
			auto* copy = new AssDialogue(*src);
			doc.file->Events.insert(std::next(doc.file->Events.iterator_to(*src)), *copy);
		}
	} catch (...) {}
}

void apply_move_cues(AegisubDocument& doc, json::UnknownElement const& cmd) {
	// 简化实现：把选中行与相邻未选中行交换（与 TS runtime 语义一致）
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto ids_it = cmd_obj.find("ids");
		if (ids_it == cmd_obj.end()) return;
		json::Array const& ids = static_cast<json::Array const&>(ids_it->second);
		int direction = obj_int(cmd, "direction");
		auto selected = [&](AssDialogue const& d) {
			for (auto const& id_el : ids)
				if (std::to_string(d.Id) == json_str(id_el)) return true;
			return false;
		};
		if (direction < 0) {
			auto it = std::next(doc.file->Events.begin());
			while (it != doc.file->Events.end()) {
				auto prev = std::prev(it);
				if (selected(*it) && !selected(*prev)) {
					doc.file->Events.splice(prev, doc.file->Events, it);
					it = std::next(prev);
				} else ++it;
			}
		} else {
			auto it = doc.file->Events.begin();
			while (it != doc.file->Events.end()) {
				auto next = std::next(it);
				if (next != doc.file->Events.end() && selected(*it) && !selected(*next)) {
					doc.file->Events.splice(it, doc.file->Events, next);
				} else ++it;
			}
		}
	} catch (...) {}
}

/// SubtitleStyle JSON 字段 → AssStyle（updateStyle 补丁与 replaceDocument 重建共用）
void set_style_field(AssStyle& style, std::string const& key, json::UnknownElement const& value) {
	if (key == "name") style.name = json_str(value);
	else if (key == "fontName") style.font = json_str(value);
	else if (key == "fontSize") style.fontsize = json_double(value);
	else if (key == "primaryColor") style.primary = agi::Color(json_str(value));
	else if (key == "secondaryColor") style.secondary = agi::Color(json_str(value));
	else if (key == "outlineColor") style.outline = agi::Color(json_str(value));
	else if (key == "backColor") style.shadow = agi::Color(json_str(value));
	else if (key == "bold") style.bold = json_bool(value);
	else if (key == "italic") style.italic = json_bool(value);
	else if (key == "underline") style.underline = json_bool(value);
	else if (key == "strikeout") style.strikeout = json_bool(value);
	else if (key == "scaleX") style.scalex = json_double(value);
	else if (key == "scaleY") style.scaley = json_double(value);
	else if (key == "spacing") style.spacing = json_double(value);
	else if (key == "angle") style.angle = json_double(value);
	else if (key == "borderStyle") style.borderstyle = json_int(value);
	else if (key == "outline") style.outline_w = json_double(value);
	else if (key == "shadow") style.shadow_w = json_double(value);
	else if (key == "alignment") style.alignment = json_int(value);
	else if (key == "marginL") style.Margin[0] = json_int(value);
	else if (key == "marginR") style.Margin[1] = json_int(value);
	else if (key == "marginV") style.Margin[2] = json_int(value);
	else if (key == "encoding") style.encoding = json_int(value);
}

void apply_update_style(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string id = obj_get(cmd, "id");
	AssStyle* style = find_style(*doc.file, id);
	if (!style) return;
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto patch_it = cmd_obj.find("patch");
		if (patch_it == cmd_obj.end()) return;
		json::Object const& p = static_cast<json::Object const&>(patch_it->second);
		for (auto const& [key, value] : p) set_style_field(*style, key, value);
		style->UpdateData();
	} catch (...) {}
}

// ---------------------------------------------------------------------------
// dialog_style_editor.cpp StyleRenamer：脚本内样式引用改名
// ---------------------------------------------------------------------------

struct StyleRenamer {
	std::string const& source_name;
	std::string const& new_name;

	/// 源码 StyleRenamer::ProcessTag：标签名为 \r、参数为 TEXT 且等于原样式名
	static void ProcessTag(std::string const& tag, AssOverrideParameter* param, void* userData) {
		auto* self = static_cast<StyleRenamer*>(userData);
		if (tag == "\\r" && param->GetType() == VariableDataType::TEXT &&
		    param->Get<std::string>() == self->source_name)
			param->Set(self->new_name);
	}

	/// 源码 StyleRenamer::Replace（Walk(true)）：逐行改 Style 字段与 \r 标签后回写文本
	void Replace(AssFile& file) {
		for (auto& diag : file.Events) {
			if (diag.Style.get() == source_name)
				diag.Style = boost::flyweight<std::string>(new_name);
			auto blocks = diag.ParseTags();
			for (auto block : blocks | agi::of_type<AssDialogueBlockOverride>())
				block->ProcessParameters(&StyleRenamer::ProcessTag, this);
			diag.UpdateText(blocks);
		}
	}
};

void apply_rename_style_references(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string const from = obj_get(cmd, "from");
	std::string const to = obj_get(cmd, "to");
	if (from.empty() || from == to) return;
	try {
		StyleRenamer renamer{from, to};
		renamer.Replace(*doc.file);
	} catch (...) {}
}

void apply_add_style(AegisubDocument& doc, json::UnknownElement const& cmd) {
	AssStyle* style = new AssStyle;
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto s_it = cmd_obj.find("style");
		if (s_it != cmd_obj.end()) {
			json::Object const& s = static_cast<json::Object const&>(s_it->second);
			auto name_it = s.find("name");
			if (name_it != s.end()) style->name = json_str(name_it->second);
		}
	} catch (...) {}
	doc.file->Styles.push_back(*style);
}

void apply_delete_style(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string id = obj_get(cmd, "id");
	AssStyle* style = find_style(*doc.file, id);
	if (!style) return;
	if (doc.file->Styles.size() <= 1) return;
	std::string fallback;
	for (auto& s : doc.file->Styles)
		if (s.name != id) {
			fallback = s.name;
			break;
		}
	for (auto& cue : doc.file->Events)
		if (cue.Style.get() == id) cue.Style = boost::flyweight<std::string>(fallback);
	doc.file->Styles.erase_and_dispose(doc.file->Styles.iterator_to(*style), [](AssStyle* e) { delete e; });
}

void apply_reorder_styles(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto ids_it = cmd_obj.find("ids");
		if (ids_it == cmd_obj.end()) return;
		json::Array const& ids = static_cast<json::Array const&>(ids_it->second);
		int position = 0;
		for (auto const& id_el : ids) {
			AssStyle* style = find_style(*doc.file, json_str(id_el));
			if (!style) continue;
			auto target = doc.file->Styles.begin();
			std::advance(target, std::min(position, static_cast<int>(doc.file->Styles.size())));
			doc.file->Styles.splice(target, doc.file->Styles, doc.file->Styles.iterator_to(*style));
			++position;
		}
	} catch (...) {}
}

void apply_update_script_info(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto patch_it = cmd_obj.find("patch");
		if (patch_it == cmd_obj.end()) return;
		json::Object const& patch = static_cast<json::Object const&>(patch_it->second);
		for (auto const& [key, value] : patch)
			doc.file->SetScriptInfo(key, json_str(value));
	} catch (...) {}
}

void apply_add_attachment(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto item_it = cmd_obj.find("attachment");
		if (item_it == cmd_obj.end()) return;
		json::Object const& item = static_cast<json::Object const&>(item_it->second);
		std::string name = obj_get(item, "name");
		if (name.empty()) return;
		bool font = obj_get(item, "group") == "font";
		auto raw = base64_decode(obj_get(item, "data"));
		std::string data = attachment_entry_data(name, font, raw);
		AssEntryGroup group = font ? AssEntryGroup::FONT : AssEntryGroup::GRAPHIC;
		for (auto& attachment : doc.file->Attachments) {
			if (same_attachment(attachment, name, font)) {
				attachment = AssAttachment(data, group);
				return;
			}
		}
		doc.file->Attachments.emplace_back(data, group);
	} catch (...) {}
}

void apply_delete_attachment(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string name = obj_get(cmd, "name");
	bool font = obj_get(cmd, "group") == "font";
	auto& attachments = doc.file->Attachments;
	attachments.erase(
		std::remove_if(attachments.begin(), attachments.end(), [&](AssAttachment const& attachment) {
			return same_attachment(attachment, name, font);
		}),
		attachments.end());
}

void merge_properties_object(ProjectProperties& p, json::Object const& patch) {
	for (auto const& [key, value] : patch) {
		if (key == "automationScripts") p.automation_scripts = json_str(value);
		else if (key == "exportFilters") p.export_filters = json_str(value);
		else if (key == "exportEncoding") p.export_encoding = json_str(value);
		else if (key == "styleStorage") p.style_storage = json_str(value);
		else if (key == "audioFile") p.audio_file = json_str(value);
		else if (key == "videoFile") p.video_file = json_str(value);
		else if (key == "timecodesFile") p.timecodes_file = json_str(value);
		else if (key == "keyframesFile") p.keyframes_file = json_str(value);
		else if (key == "videoZoom") p.video_zoom = json_double(value);
		else if (key == "arValue") p.ar_value = json_double(value);
		else if (key == "scrollPosition") p.scroll_position = json_int(value);
		else if (key == "activeRow") p.active_row = json_int(value);
		else if (key == "arMode") p.ar_mode = json_int(value);
		else if (key == "videoPosition") p.video_position = json_int(value);
	}
}

void apply_update_properties(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto patch_it = cmd_obj.find("patch");
		if (patch_it == cmd_obj.end()) return;
		merge_properties_object(doc.file->Properties, static_cast<json::Object const&>(patch_it->second));
	} catch (...) {}
}

void apply_sort_cues(AegisubDocument& doc) {
	// boost::intrusive list 原地排序（避免 clear+重建造成 use-after-free）
	doc.file->Events.sort([](AssDialogue const& a, AssDialogue const& b) {
		int sa = static_cast<int>(a.Start), sb = static_cast<int>(b.Start);
		if (sa != sb) return sa < sb;
		return static_cast<int>(a.End) < static_cast<int>(b.End);
	});
}

void apply_sort_cues_by(AegisubDocument& doc, json::UnknownElement const& cmd) {
	std::string column = obj_get(cmd, "column");
	auto ci = [](std::string const& s) {
		std::string out;
		out.reserve(s.size());
		for (char c : s) out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
		return out;
	};
	doc.file->Events.sort([&](AssDialogue const& a, AssDialogue const& b) {
		if (column == "end") return static_cast<int>(a.End) < static_cast<int>(b.End);
		if (column == "style") return ci(a.Style.get()) < ci(b.Style.get());
		if (column == "actor") return ci(a.Actor.get()) < ci(b.Actor.get());
		if (column == "effect") return ci(a.Effect.get()) < ci(b.Effect.get());
		if (column == "layer") return a.Layer < b.Layer;
		int sa = static_cast<int>(a.Start), sb = static_cast<int>(b.Start);
		if (sa != sb) return sa < sb;
		return static_cast<int>(a.End) < static_cast<int>(b.End);
	});
}

// Automation 整表重放：以 Lua subtitles 表最终对白重建 Events（与 TS runtime 一致）
void replace_events(AegisubDocument& doc, json::Array const& cues) {
	while (!doc.file->Events.empty())
		doc.file->Events.erase_and_dispose(doc.file->Events.begin(), [](AssDialogue* e) { delete e; });
	for (auto const& cue_el : cues) {
		json::Object const& c = static_cast<json::Object const&>(cue_el);
		auto sget = [&](char const* k) -> std::string {
			auto it = c.find(k);
			return it == c.end() ? std::string() : json_str(it->second);
		};
		auto iget = [&](char const* k) -> int {
			auto it = c.find(k);
			return it == c.end() ? 0 : json_int(it->second);
		};
		auto* entry = new AssDialogue;
		entry->Layer = iget("layer");
		entry->Start = agi::Time(iget("startMs"));
		entry->End = agi::Time(iget("endMs"));
		std::string style = sget("style");
		if (!style.empty()) entry->Style = boost::flyweight<std::string>(style);
		entry->Actor = boost::flyweight<std::string>(sget("actor"));
		entry->Margin[0] = iget("marginL");
		entry->Margin[1] = iget("marginR");
		entry->Margin[2] = iget("marginV");
		entry->Effect = boost::flyweight<std::string>(sget("effect"));
		entry->Text = boost::flyweight<std::string>(sget("text"));
		auto comment_it = c.find("comment");
		entry->Comment = comment_it == c.end() ? false : json_bool(comment_it->second);
		doc.file->Events.push_back(*entry);
	}
	if (doc.file->Events.empty()) doc.file->Events.push_back(*new AssDialogue);
}

// Automation 整表重放（auto4_lua_assfile.cpp ProcessingComplete 的 apply_lines）：
// info 缺省表示脚本未触碰信息段（保留现状）；styles 空数组保留原样（web 侧约定）
void apply_replace_document(AegisubDocument& doc, json::UnknownElement const& cmd) {
	try {
		json::Object const& cmd_obj = static_cast<json::Object const&>(cmd);
		auto info_it = cmd_obj.find("info");
		if (info_it != cmd_obj.end()) {
			doc.file->Info.clear();
			json::Object const& info = static_cast<json::Object const&>(info_it->second);
			for (auto const& [key, value] : info) doc.file->SetScriptInfo(key, json_str(value));
		}
		auto styles_it = cmd_obj.find("styles");
		if (styles_it != cmd_obj.end()) {
			json::Array const& styles = static_cast<json::Array const&>(styles_it->second);
			if (!styles.empty()) {
				while (!doc.file->Styles.empty())
					doc.file->Styles.erase_and_dispose(doc.file->Styles.begin(), [](AssStyle* e) { delete e; });
				for (auto const& style_el : styles) {
					json::Object const& s = static_cast<json::Object const&>(style_el);
					auto* style = new AssStyle;
					for (auto const& [key, value] : s) set_style_field(*style, key, value);
					style->UpdateData();
					doc.file->Styles.push_back(*style);
				}
			}
		}
		auto cues_it = cmd_obj.find("cues");
		if (cues_it != cmd_obj.end())
			replace_events(doc, static_cast<json::Array const&>(cues_it->second));
	} catch (...) {}
}

void apply_commands(AegisubDocument& doc, json::Array const& commands) {
	for (auto const& cmd : commands) {
		std::string type = obj_get(cmd, "type");
		if (type == "updateCue") apply_update_cue(doc, cmd);
		else if (type == "addCue") apply_add_cue(doc, cmd);
		else if (type == "deleteCues") apply_delete_cues(doc, cmd);
		else if (type == "duplicateCues") apply_duplicate_cues(doc, cmd);
		else if (type == "moveCues") apply_move_cues(doc, cmd);
		else if (type == "updateStyle") apply_update_style(doc, cmd);
		else if (type == "renameStyleReferences") apply_rename_style_references(doc, cmd);
		else if (type == "addStyle") apply_add_style(doc, cmd);
		else if (type == "deleteStyle") apply_delete_style(doc, cmd);
		else if (type == "reorderStyles") apply_reorder_styles(doc, cmd);
		else if (type == "updateScriptInfo") apply_update_script_info(doc, cmd);
		else if (type == "addAttachment") apply_add_attachment(doc, cmd);
		else if (type == "deleteAttachment") apply_delete_attachment(doc, cmd);
		else if (type == "updateProperties") apply_update_properties(doc, cmd);
		else if (type == "sortCues") apply_sort_cues(doc);
		else if (type == "sortCuesBy") apply_sort_cues_by(doc, cmd);
		else if (type == "replaceDocument") apply_replace_document(doc, cmd);
	}
}

// ---------------------------------------------------------------------------
// 搜索替换（对齐 Aegisub SearchReplaceEngine 语义的子集）
// ---------------------------------------------------------------------------

struct SearchSettings {
	std::string find;
	std::string replace_with;
	std::string field = "text"; // text | style | actor | effect
	bool match_case = false;
	bool use_regex = false;
	bool exact_match = false;
	bool skip_tags = true;
};

bool json_bool_member(json::UnknownElement const& el, char const* key) {
	try {
		json::Object const& obj = static_cast<json::Object const&>(el);
		auto it = obj.find(key);
		if (it == obj.end()) return false;
		return json_bool(it->second);
	} catch (...) { return false; }
}

SearchSettings parse_search_settings(json::UnknownElement const& el) {
	SearchSettings s;
	s.find = obj_get(el, "find");
	s.replace_with = obj_get(el, "replaceWith");
	s.field = obj_get(el, "field");
	if (s.field.empty()) s.field = "text";
	s.match_case = json_bool_member(el, "matchCase");
	s.use_regex = json_bool_member(el, "useRegex");
	s.exact_match = json_bool_member(el, "exactMatch");
	s.skip_tags = json_bool_member(el, "skipTags");
	return s;
}

std::string lower_ascii(std::string const& s) {
	std::string out(s);
	for (char& c : out) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return out;
}

std::string line_field(AssDialogue const& d, std::string const& field) {
	if (field == "style") return d.Style.get();
	if (field == "actor") return d.Actor.get();
	if (field == "effect") return d.Effect.get();
	return d.Text.get();
}

void set_line_field(AssDialogue& d, std::string const& field, std::string const& value) {
	if (field == "style") d.Style = boost::flyweight<std::string>(value);
	else if (field == "actor") d.Actor = boost::flyweight<std::string>(value);
	else if (field == "effect") d.Effect = boost::flyweight<std::string>(value);
	else d.Text = boost::flyweight<std::string>(value);
}

// 去 override 块 {…}，并记录 精简索引 → 原始索引 的映射
struct StrippedText {
	std::string text;
	std::vector<size_t> map;
};

StrippedText strip_override_blocks(std::string const& src) {
	StrippedText out;
	out.map.reserve(src.size());
	bool in_block = false;
	for (size_t i = 0; i < src.size(); ++i) {
		if (src[i] == '{') { in_block = true; continue; }
		if (src[i] == '}') { in_block = false; continue; }
		if (!in_block) {
			out.text += src[i];
			out.map.push_back(i);
		}
	}
	return out;
}

struct SearchMatch {
	size_t start;
	size_t end;
};

std::vector<SearchMatch> find_in(std::string const& haystack, SearchSettings const& s, std::regex const& re) {
	std::vector<SearchMatch> matches;
	auto push_all = [&]() {
		auto begin = std::sregex_iterator(haystack.begin(), haystack.end(), re);
		auto end = std::sregex_iterator();
		for (auto it = begin; it != end; ++it)
			matches.push_back({static_cast<size_t>(it->position()), static_cast<size_t>(it->position() + it->length())});
	};
	if (s.use_regex) {
		push_all();
	} else if (s.match_case) {
		size_t pos = 0;
		while ((pos = haystack.find(s.find, pos)) != std::string::npos) {
			matches.push_back({pos, pos + s.find.size()});
			pos += s.find.size();
		}
	} else {
		std::string needle = lower_ascii(s.find);
		std::string hay = lower_ascii(haystack);
		size_t pos = 0;
		while ((pos = hay.find(needle, pos)) != std::string::npos) {
			matches.push_back({pos, pos + needle.size()});
			pos += needle.size();
		}
	}
	if (s.exact_match) {
		for (auto it = matches.begin(); it != matches.end();) {
			if (!(it->start == 0 && it->end == haystack.size())) it = matches.erase(it);
			else ++it;
		}
	}
	return matches;
}

// 搜索单个事件，返回 原文本中的匹配区间（text 字段且 skipTags 时做映射）
std::vector<SearchMatch> search_line(AssDialogue const& d, SearchSettings const& s, std::regex const& re) {
	std::string raw = line_field(d, s.field);
	bool is_text = s.field == "text" || s.field.empty();
	if (is_text && s.skip_tags) {
		StrippedText st = strip_override_blocks(raw);
		auto matches = find_in(st.text, s, re);
		std::vector<SearchMatch> out;
		out.reserve(matches.size());
		for (auto const& m : matches) {
			if (m.end > st.map.size()) continue;
			out.push_back({st.map[m.start], (m.end > 0 ? st.map[m.end - 1] : st.map[m.start]) + 1});
		}
		return out;
	}
	return find_in(raw, s, re);
}

std::string apply_replacements(std::string const& src, std::vector<SearchMatch> const& matches, std::string const& replacement) {
	if (matches.empty()) return src;
	std::string out;
	size_t last = 0;
	for (auto const& m : matches) {
		if (m.start < last) continue;
		out.append(src, last, m.start - last);
		out += replacement;
		last = m.end;
	}
	out.append(src, last, src.size() - last);
	return out;
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

std::string inline_string_encode(std::string const& input) {
	std::string out;
	out.reserve(input.size());
	static const char* hex = "0123456789ABCDEF";
	for (unsigned char c : input) {
		if (c <= 0x1f || c == '#' || c == ',' || c == ':' || c == '|') {
			out += '#';
			out += hex[(c >> 4) & 0x0f];
			out += hex[c & 0x0f];
		} else {
			out += static_cast<char>(c);
		}
	}
	return out;
}

/// AssSubtitleFormat::Write(ProjectProperties) 的文本行（不含 section 头）
std::vector<std::string> project_garbage_lines(ProjectProperties const& p, bool save_ui_state) {
	std::vector<std::string> lines;
	auto add = [&](char const* key, std::string const& value) {
		if (!value.empty()) lines.push_back(std::string(key) + ": " + value);
	};
	auto add_int = [&](char const* key, int value) {
		if (value != 0) lines.push_back(std::string(key) + ": " + std::to_string(value));
	};
	add("Automation Scripts", p.automation_scripts);
	add("Export Filters", p.export_filters);
	add("Export Encoding", p.export_encoding);
	add("Last Style Storage", p.style_storage);
	add("Audio File", p.audio_file);
	add("Video File", p.video_file);
	add("Timecodes File", p.timecodes_file);
	add("Keyframes File", p.keyframes_file);
	add_int("Video AR Mode", p.ar_mode);
	if (p.ar_value != 0) lines.push_back("Video AR Value: " + std::to_string(p.ar_value));
	if (save_ui_state) {
		if (p.video_zoom != 0) lines.push_back("Video Zoom Percent: " + std::to_string(static_cast<int>(p.video_zoom)));
		add_int("Scroll Position", p.scroll_position);
		add_int("Active Line", p.active_row);
		add_int("Video Position", p.video_position);
	}
	return lines;
}

std::vector<std::string> extradata_lines(AssFile const& file) {
	std::vector<std::string> lines;
	for (auto const& entry : file.Extradata) {
		std::string key = inline_string_encode(entry.key);
		std::string encoded = inline_string_encode(entry.value);
		std::string prefix = "Data: " + std::to_string(entry.id) + "," + key + ",";
		if (4 * entry.value.size() < 3 * encoded.size())
			lines.push_back(prefix + "u" + agi::ass::UUEncode(entry.value, false));
		else
			lines.push_back(prefix + "e" + encoded);
	}
	return lines;
}

std::string export_ass_file(AssFile const& file, std::vector<RawSection> const& passthrough_sections, bool clean, bool save_ui_state, ProjectProperties const* override_properties = nullptr) {
	std::string out;
	out += "[Script Info]\r\n";
	out += "; Script generated by Aegisub Web\r\n";
	out += "; https://github.com/op200/aegisub-web\r\n";
	for (auto const& info : file.Info) out += std::string(info.GetEntryData()) + "\r\n";

	if (!clean) {
		out += "\r\n[Aegisub Project Garbage]\r\n";
		auto const& properties = override_properties ? *override_properties : file.Properties;
		for (auto const& line : project_garbage_lines(properties, save_ui_state))
			out += line + "\r\n";
	}

	out += "\r\n[V4+ Styles]\r\n";
	out += "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\r\n";
	for (auto const& style : file.Styles) out += style.GetEntryData() + "\r\n";

	AssEntryGroup last_group = AssEntryGroup::GROUP_MAX;
	for (auto const& attachment : file.Attachments) {
		if (attachment.Group() != last_group) {
			out += attachment.Group() == AssEntryGroup::FONT ? "\r\n[Fonts]\r\n" : "\r\n[Graphics]\r\n";
			last_group = attachment.Group();
		}
		out += attachment.GetEntryData() + "\r\n";
	}

	out += "\r\n[Events]\r\n";
	out += "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n";
	for (auto const& cue : file.Events) out += cue.GetEntryData() + "\r\n";

	if (!clean && !file.Extradata.empty()) {
		out += "\r\n[Aegisub Extradata]\r\n";
		for (auto const& line : extradata_lines(file)) out += line + "\r\n";
	}

	for (auto const& section : passthrough_sections) {
		out += "\r\n[" + section.name + "]\r\n";
		for (auto const& line : section.lines) out += line + "\r\n";
	}
	return out;
}

std::string export_ass(AegisubDocument const& doc, bool clean, bool save_ui_state, ProjectProperties const* override_properties = nullptr) {
	return export_ass_file(*doc.file, doc.passthrough_sections, clean, save_ui_state, override_properties);
}

// ---------------------------------------------------------------------------
// 会话历史（撤销/重做栈）跨刷新持久化
// ---------------------------------------------------------------------------

json::Object history_entry_to_json(UndoEntry const& entry, std::vector<RawSection> const& passthrough_sections) {
	json::Object out;
	out["label"] = entry.label;
	out["ass"] = export_ass_file(*entry.file, passthrough_sections, false, true, nullptr);
	json::Array cue_ids;
	for (auto const& cue : entry.file->Events) cue_ids.push_back(std::to_string(cue.Id));
	out["cueIds"] = std::move(cue_ids);
	json::Array selected;
	for (int id : entry.selected) selected.push_back(std::to_string(id));
	out["selected"] = std::move(selected);
	if (entry.active >= 0) out["activeId"] = std::to_string(entry.active);
	else out["activeId"] = json::Null();
	json::Object text_selection;
	text_selection["pos"] = static_cast<int64_t>(entry.text_pos);
	text_selection["start"] = static_cast<int64_t>(entry.text_sel_start);
	text_selection["end"] = static_cast<int64_t>(entry.text_sel_end);
	out["textSelection"] = std::move(text_selection);
	return out;
}

std::string history_to_json(AegisubDocument const& doc, int32_t limit) {
	json::Object out;
	out["format"] = doc.format;
	out["sourceName"] = doc.source_name;
	out["revision"] = static_cast<int64_t>(doc.revision);
	auto dump_stack = [&](std::vector<UndoEntry> const& stack) {
		json::Array arr;
		size_t start = 0;
		if (limit > 0 && stack.size() > static_cast<size_t>(limit))
			start = stack.size() - static_cast<size_t>(limit);
		for (size_t i = start; i < stack.size(); ++i)
			arr.push_back(history_entry_to_json(stack[i], doc.passthrough_sections));
		return arr;
	};
	json::Array undo = dump_stack(doc.undo_stack);
	json::Array redo = dump_stack(doc.redo_stack);
	out["undo"] = std::move(undo);
	out["redo"] = std::move(redo);
	return json_to_string(json::UnknownElement(std::move(out)));
}

struct HistoryEntryData {
	std::string label;
	std::string ass;
	std::vector<std::string> cue_ids;
	std::vector<std::string> selected;
	std::string active_id;
	int text_pos = 0;
	int text_sel_start = 0;
	int text_sel_end = 0;
};

std::vector<std::string> json_string_array(json::Object const& obj, char const* key) {
	std::vector<std::string> out;
	auto it = obj.find(key);
	if (it == obj.end()) return out;
	if (probe_json(it->second).kind != JsonProbe::Kind::Array) return out;
	json::Array const& arr = static_cast<json::Array const&>(it->second);
	for (auto const& item : arr) out.push_back(json_str(item));
	return out;
}

int json_object_int(json::Object const& obj, char const* key) {
	auto it = obj.find(key);
	if (it == obj.end()) return 0;
	return json_int(it->second);
}

std::vector<HistoryEntryData> parse_history_entries(json::Array const& arr) {
	std::vector<HistoryEntryData> out;
	for (auto const& item : arr) {
		json::Object const* obj = as_object(item);
		if (!obj) continue;
		HistoryEntryData entry;
		entry.label = obj_get(*obj, "label");
		entry.ass = obj_get(*obj, "ass");
		entry.cue_ids = json_string_array(*obj, "cueIds");
		entry.selected = json_string_array(*obj, "selected");
		entry.active_id = obj_get(*obj, "activeId");
		auto ts_it = obj->find("textSelection");
		if (ts_it != obj->end()) {
			if (json::Object const* ts = as_object(ts_it->second)) {
				entry.text_pos = json_object_int(*ts, "pos");
				entry.text_sel_start = json_object_int(*ts, "start");
				entry.text_sel_end = json_object_int(*ts, "end");
			}
		}
		out.push_back(std::move(entry));
	}
	return out;
}

int32_t import_history(AegisubDocument& doc, std::string const& history_json) {
	std::istringstream stream(history_json);
	auto parsed = agi::json_util::parse(stream);
	json::Object const* root = as_object(parsed);
	if (!root) {
		set_error("invalid history json");
		return -1;
	}
	std::string format = obj_get(*root, "format");
	if (format.empty()) format = "ass";
	std::string source_name = obj_get(*root, "sourceName");
	if (source_name.empty()) source_name = "untitled.ass";
	int revision = json_object_int(*root, "revision");
	auto get_entries = [&](char const* key) {
		auto it = root->find(key);
		if (it == root->end()) return std::vector<HistoryEntryData>{};
		if (probe_json(it->second).kind != JsonProbe::Kind::Array)
			return std::vector<HistoryEntryData>{};
		return parse_history_entries(static_cast<json::Array const&>(it->second));
	};
	std::vector<HistoryEntryData> undo_data = get_entries("undo");
	std::vector<HistoryEntryData> redo_data = get_entries("redo");
	if (undo_data.empty()) {
		set_error("empty history");
		return -1;
	}

	// 为所有快照中出现的原始行 id 分配本次运行期的新 id：同一原始 id 跨快照映射一致，
	// 且新 id 全部由 AssDialogue 构造器从全局 next_id 分配，后续新建行不会与恢复的行冲突
	std::unordered_map<std::string, int> id_map;
	auto ensure_id = [&](std::string const& original) -> int {
		if (original.empty()) return -1;
		auto found = id_map.find(original);
		if (found != id_map.end()) return found->second;
		AssDialogue dummy;
		int fresh = dummy.Id;
		id_map.emplace(original, fresh);
		return fresh;
	};
	auto collect_ids = [&](std::vector<HistoryEntryData> const& entries) {
		for (auto const& entry : entries) {
			for (auto const& id : entry.cue_ids) ensure_id(id);
			for (auto const& id : entry.selected) ensure_id(id);
			ensure_id(entry.active_id);
		}
	};
	collect_ids(undo_data);
	collect_ids(redo_data);

	int version = format == "ssa" ? 0 : 1;
	auto build_entry = [&](HistoryEntryData const& data) -> UndoEntry {
		UndoEntry entry;
		entry.file = std::make_unique<AssFile>();
		AssParser parser(entry.file.get(), version);
		for (auto const& line : split_lines(data.ass)) parser.AddLine(line);
		if (entry.file->Styles.empty()) entry.file->Styles.push_back(*new AssStyle);
		if (entry.file->Events.empty()) entry.file->Events.push_back(*new AssDialogue);
		auto cue_it = entry.file->Events.begin();
		for (size_t i = 0; i < data.cue_ids.size() && cue_it != entry.file->Events.end(); ++i, ++cue_it) {
			auto found = id_map.find(data.cue_ids[i]);
			if (found != id_map.end()) cue_it->Id = found->second;
		}
		entry.label = data.label;
		for (auto const& id : data.selected) {
			auto found = id_map.find(id);
			if (found != id_map.end()) entry.selected.push_back(found->second);
		}
		auto active = id_map.find(data.active_id);
		if (!data.active_id.empty() && active != id_map.end()) entry.active = active->second;
		entry.text_pos = data.text_pos;
		entry.text_sel_start = data.text_sel_start;
		entry.text_sel_end = data.text_sel_end;
		return entry;
	};
	std::vector<UndoEntry> undo_stack;
	for (auto const& data : undo_data) undo_stack.push_back(build_entry(data));
	std::vector<UndoEntry> redo_stack;
	for (auto const& data : redo_data) redo_stack.push_back(build_entry(data));

	doc.format = format;
	doc.source_name = source_name;
	doc.revision = revision;
	doc.passthrough_sections = scan_unknown_sections(undo_data.back().ass);
	doc.undo_stack = std::move(undo_stack);
	doc.redo_stack = std::move(redo_stack);
	doc.file = clone_file(*doc.undo_stack.back().file);
	doc.coalescable = false;
	int depth = std::max(doc.undo_depth, 2);
	while (static_cast<int>(doc.undo_stack.size()) > depth)
		doc.undo_stack.erase(doc.undo_stack.begin());
	return 0;
}

std::string srt_time(int ms) {
	int total = ms;
	int h = total / 3600000; total %= 3600000;
	int m = total / 60000; total %= 60000;
	int s = total / 1000; total %= 1000;
	char buf[32];
	snprintf(buf, sizeof(buf), "%02d:%02d:%02d,%03d", h, m, s, total);
	return buf;
}

/// SRTSubtitleFormat::ConvertTags 的 C++ 版：b/i/s/u 覆写 → SRT 标签
std::string srt_convert_tags(std::string const& text) {
	std::string out;
	bool bold = false, italic = false, strike = false, underline = false;
	size_t pos = 0;
	while (pos < text.size()) {
		if (text[pos] != '{') {
			out += text[pos++];
			continue;
		}
		size_t end = text.find('}', pos);
		if (end == std::string::npos) {
			out += text.substr(pos);
			break;
		}
		std::string block = text.substr(pos + 1, end - pos - 1);
		size_t tag_pos = 0;
		while (tag_pos < block.size()) {
			size_t start = block.find('\\', tag_pos);
			if (start == std::string::npos) break;
			size_t next = block.find('\\', start + 1);
			std::string tag = block.substr(start + 1, next == std::string::npos ? std::string::npos : next - start - 1);
			tag_pos = next == std::string::npos ? block.size() : next;
			if (tag.size() < 2) continue;
			bool* state = nullptr;
			char name = tag[0];
			if (name == 'b') state = &bold;
			else if (name == 'i') state = &italic;
			else if (name == 's') state = &strike;
			else if (name == 'u') state = &underline;
			if (!state) continue;
			std::string param = tag.substr(1);
			auto comma = param.find(',');
			if (comma != std::string::npos) param = param.substr(0, comma);
			bool value = !param.empty() && param != "0";
			std::string name_str(1, name);
			if (value && !*state) out += "<" + name_str + ">";
			if (!value && *state) out += "</" + name_str + ">";
			*state = value;
		}
		pos = end + 1;
	}
	if (bold) out += "</b>";
	if (italic) out += "</i>";
	if (strike) out += "</s>";
	if (underline) out += "</u>";
	return out;
}

std::string export_srt(AegisubDocument const& doc) {
	std::vector<AssDialogue const*> events;
	for (auto const& cue : doc.file->Events) events.push_back(&cue);
	std::stable_sort(events.begin(), events.end(), [](AssDialogue const* a, AssDialogue const* b) {
		return static_cast<int>(a->Start) < static_cast<int>(b->Start);
	});

	std::string out;
	int index = 1;
	for (auto const* cue : events) {
		if (cue->Comment || cue->Text.get().empty()) continue;
		out += std::to_string(index++) + "\r\n";
		out += srt_time(static_cast<int>(cue->Start)) + " --> " + srt_time(static_cast<int>(cue->End)) + "\r\n";
		std::string text = srt_convert_tags(cue->Text.get());
		std::string clean;
		for (size_t i = 0; i < text.size(); ++i) {
			if (text[i] == '\\' && i + 1 < text.size() && std::tolower(static_cast<unsigned char>(text[i + 1])) == 'n') {
				clean += "\r\n";
				++i;
			} else clean += text[i];
		}
		out += clean + "\r\n\r\n";
	}
	return out;
}

} // namespace

// ---------------------------------------------------------------------------
// C ABI
// ---------------------------------------------------------------------------

extern "C" {

uint32_t aegisub_core_abi_version(void) { return 8; }

aegisub_document_t aegisub_document_create(void) {
	try {
		auto* doc = new AegisubDocument;
		doc->file = std::make_unique<AssFile>();
		create_default_document(*doc->file);
		// 栈底压入初始撤销点（源码 Load/Close 路径 Commit("", COMMIT_NEW)）：
		// 缺失会让首次提交成为伪栈底，canUndo 恒 false、首条编辑不可撤销
		doc->undo_stack.push_back(make_entry(*doc, ""));
		return reinterpret_cast<aegisub_document_t>(doc);
	} catch (std::exception const& e) {
		set_error(e.what());
		return 0;
	}
}

void aegisub_document_destroy(aegisub_document_t document) {
	delete reinterpret_cast<AegisubDocument*>(document);
}

int32_t aegisub_document_open(aegisub_document_t document, const uint8_t* data, size_t size, const char* source_name) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) {
			set_error("null document");
			return -1;
		}
		doc->source_name = source_name ? source_name : "untitled.ass";
		doc->format = is_srt_name(doc->source_name) ? "srt" : (is_ssa_name(doc->source_name) ? "ssa" : "ass");
		std::string text(reinterpret_cast<const char*>(data), size);
		doc->passthrough_sections = scan_unknown_sections(text);
		doc->file = std::make_unique<AssFile>();
		if (doc->format == "srt") {
			if (!parse_srt(*doc, text)) {
				set_error("parse failed");
				return -1;
			}
		} else {
			parse_ass(*doc, text);
		}
		if (doc->file->Styles.empty()) doc->file->Styles.push_back(*new AssStyle);
		if (doc->file->Events.empty()) doc->file->Events.push_back(*new AssDialogue);
		doc->undo_stack.clear();
		doc->redo_stack.clear();
		// 栈底压入初始状态（源码加载路径 Commit("", COMMIT_NEW) 建立首个撤销点）
		doc->undo_stack.push_back(make_entry(*doc, ""));
		doc->coalescable = false;
		doc->revision = 0;
		return 0;
	} catch (std::exception const& e) {
		set_error(e.what());
		return -1;
	}
}

const char* aegisub_document_state_json(aegisub_document_t document) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) {
			set_error("null document");
			return nullptr;
		}
		auto state = document_to_json(*doc);
		// UnknownElement 拷贝构造被删除，必须显式 move 构造
		std::string json = json_to_string(json::UnknownElement(std::move(state)));
		char* buf = static_cast<char*>(malloc(json.size() + 1));
		memcpy(buf, json.c_str(), json.size() + 1);
		return buf;
	} catch (std::exception const& e) {
		set_error(e.what());
		return nullptr;
	}
}

int32_t aegisub_document_apply_json(aegisub_document_t document, const char* commands_json, const char* label, int32_t amend) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) {
			set_error("null document");
			return -1;
		}
		if (!commands_json || !*commands_json) return 0;
		std::istringstream ss(commands_json);
		auto parsed = agi::json_util::parse(ss);
		json::Array const& commands = static_cast<json::Array const&>(parsed);
		if (commands.empty()) return 0;

		std::string label_str = label ? label : "";
		// 空描述提交：数据改变但不建立撤销点（subs_controller.cpp:OnCommit 空消息早退）
		if (label_str.empty() && !doc->undo_stack.empty()) {
			apply_commands(*doc, commands);
			++doc->revision;
			return 0;
		}
		// 相邻提交合并（subs_controller.cpp:OnCommit：`commit_id == *c.commit_id+1` + redo 空 +
		// 未越过保存点）。判据里的"commit_id 邻接"等价于调用方显式声明修订上一次提交：
		// 源码由各提交点（SubsEditBox / VisualTool）持有 commit_id，只有它们自己发起的上一次
		// 提交才可能被修订（命令类提交一律传默认 -1 → 各自成点），故 ABI 直接收显式 amend 标志。
		// 另校验描述相同：非 apply 通道（aegisub_document_replace_all）也会入栈，不能让它的栈顶
		// 被随后的 amend 提交误并。源码 single_line 原位更新/弹栈重推两条合并路径对外都表现为
		// "一个撤销点"，此处统一弹栈重推。
		bool coalesce = doc->coalescable && amend != 0 && doc->redo_stack.empty() &&
		                !doc->undo_stack.empty() && doc->undo_stack.back().label == label_str;
		if (coalesce) doc->undo_stack.pop_back();

		apply_commands(*doc, commands);
		++doc->revision;
		// 新撤销点入栈即清空 redo（subs_controller.cpp:OnCommit 的 redo_stack.clear()）。
		// 缺此步则 redo 栈长期非空，而合并前提恰要求 redo 空 → 撤销过一次之后，拖拽的
		// 每次 pointermove 都会各建一个撤销点（表现为"单次拖动 = 几十次历史事件"）
		doc->redo_stack.clear();
		// 提交后快照入栈：栈顶始终是当前状态
		doc->undo_stack.push_back(make_entry(*doc, label_str));
		doc->coalescable = true;
		int depth = std::max(doc->undo_depth, 2);
		while (static_cast<int>(doc->undo_stack.size()) > depth) doc->undo_stack.erase(doc->undo_stack.begin());
		return 0;
	} catch (std::exception const& e) {
		set_error(e.what());
		return -1;
	}
}

int32_t aegisub_document_undo(aegisub_document_t document) {
	auto* doc = reinterpret_cast<AegisubDocument*>(document);
	// 栈底为初始状态，不可撤销过初始点（subs_controller.cpp:undo_stack.size() <= 1 返回）
	if (!doc || doc->undo_stack.size() <= 1) return -1;
	// 栈顶（当前状态）移入 redo 栈，然后应用新的栈顶（上一个状态）
	doc->redo_stack.push_back(std::move(doc->undo_stack.back()));
	doc->undo_stack.pop_back();
	doc->file = clone_file(*doc->undo_stack.back().file);
	doc->coalescable = false;
	return 0;
}

int32_t aegisub_document_redo(aegisub_document_t document) {
	auto* doc = reinterpret_cast<AegisubDocument*>(document);
	if (!doc || doc->redo_stack.empty()) return -1;
	doc->undo_stack.push_back(std::move(doc->redo_stack.back()));
	doc->redo_stack.pop_back();
	doc->file = clone_file(*doc->undo_stack.back().file);
	doc->coalescable = false;
	return 0;
}

int32_t aegisub_document_notify_selection(aegisub_document_t document, const char* selected_json, const char* active_id) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) {
			set_error("null document");
			return -1;
		}
		if (doc->undo_stack.empty()) return 0;
		// 选中/活动行变化实时修订栈顶条目
		// （subs_controller.cpp:OnSelectionChanged/OnActiveLineChanged）
		UndoEntry& top = doc->undo_stack.back();
		top.selected.clear();
		top.active = -1;
		if (selected_json && *selected_json) {
			std::istringstream ss(selected_json);
			auto parsed = agi::json_util::parse(ss);
			json::Array const& ids = static_cast<json::Array const&>(parsed);
			for (auto const& id : ids) {
				// 行 id 是十进制字符串（AssDialogue::Id 自 1 起递增）
				std::string const text = json_str(id);
				char* end = nullptr;
				long value = std::strtol(text.c_str(), &end, 10);
				if (end != text.c_str() && *end == '\0' && value >= 1)
					top.selected.push_back(static_cast<int>(value));
			}
		}
		if (active_id && *active_id) {
			char* end = nullptr;
			long value = std::strtol(active_id, &end, 10);
			if (end != active_id && *end == '\0' && value >= 1) top.active = static_cast<int>(value);
		}
		return 0;
	} catch (std::exception const& e) {
		set_error(e.what());
		return -1;
	}
}

int32_t aegisub_document_notify_text_selection(aegisub_document_t document, int32_t pos, int32_t sel_start, int32_t sel_end) {
	auto* doc = reinterpret_cast<AegisubDocument*>(document);
	if (!doc) {
		set_error("null document");
		return -1;
	}
	if (doc->undo_stack.empty()) return 0;
	// 编辑框文本选区变化实时修订栈顶条目
	// （subs_controller.cpp:OnTextSelectionChanged → UndoInfo::UpdateTextSelection）
	UndoEntry& top = doc->undo_stack.back();
	top.text_pos = pos;
	top.text_sel_start = sel_start;
	top.text_sel_end = sel_end;
	return 0;
}

int32_t aegisub_document_mark_saved(aegisub_document_t document) {
	auto* doc = reinterpret_cast<AegisubDocument*>(document);
	if (!doc) {
		set_error("null document");
		return -1;
	}
	// 保存后下一次提交不再与保存前合并（subs_controller.cpp:saved_commit_id+1 != commit_id）
	doc->coalescable = false;
	return 0;
}

int32_t aegisub_document_configure(aegisub_document_t document, int32_t undo_levels) {
	auto* doc = reinterpret_cast<AegisubDocument*>(document);
	if (!doc) {
		set_error("null document");
		return -1;
	}
	doc->undo_depth = undo_levels;
	return 0;
}

const uint8_t* aegisub_document_export(aegisub_document_t document, const char* format, int32_t clean, int32_t save_ui_state, const char* properties_json, size_t* size) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) {
			set_error("null document");
			return nullptr;
		}
		ProjectProperties override_properties = doc->file->Properties;
		bool has_override = false;
		if (properties_json && *properties_json) {
			try {
				std::istringstream stream{std::string(properties_json)};
				json::UnknownElement parsed;
				json::Reader::Read(parsed, stream);
				merge_properties_object(override_properties, static_cast<json::Object const&>(parsed));
				has_override = true;
			} catch (...) {}
		}
		std::string out = (format && std::string_view(format) == "srt")
			? export_srt(*doc)
			: export_ass(*doc, clean != 0, save_ui_state != 0, has_override ? &override_properties : nullptr);
		uint8_t* buf = static_cast<uint8_t*>(malloc(out.size()));
		memcpy(buf, out.data(), out.size());
		if (size) *size = out.size();
		return buf;
	} catch (std::exception const& e) {
		set_error(e.what());
		return nullptr;
	}
}

const char* aegisub_document_search(aegisub_document_t document, const char* settings_json) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) { set_error("null document"); return nullptr; }
		if (!settings_json) { set_error("null settings"); return nullptr; }
		std::istringstream ss(settings_json);
		auto parsed = agi::json_util::parse(ss);
		SearchSettings settings = parse_search_settings(parsed);

		std::regex re;
		std::regex::flag_type flags = std::regex::ECMAScript;
		if (!settings.match_case) flags |= std::regex::icase;
		try { re = std::regex(settings.find, flags); }
		catch (std::regex_error const& e) { set_error(e.what()); return nullptr; }

		json::Array matches;
		for (auto const& cue : doc->file->Events) {
			auto found = search_line(cue, settings, re);
			for (auto const& m : found) {
				json::Object entry;
				entry["id"] = std::to_string(cue.Id);
				entry["start"] = static_cast<double>(m.start);
				entry["end"] = static_cast<double>(m.end);
				entry["field"] = settings.field;
				matches.push_back(std::move(entry));
			}
		}
		std::string json = json_to_string(json::UnknownElement(std::move(matches)));
		char* buf = static_cast<char*>(malloc(json.size() + 1));
		memcpy(buf, json.c_str(), json.size() + 1);
		return buf;
	} catch (std::exception const& e) {
		set_error(e.what());
		return nullptr;
	}
}

int32_t aegisub_document_replace_all(aegisub_document_t document, const char* settings_json) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) { set_error("null document"); return -1; }
		if (!settings_json) { set_error("null settings"); return -1; }
		std::istringstream ss(settings_json);
		auto parsed = agi::json_util::parse(ss);
		SearchSettings settings = parse_search_settings(parsed);

		std::regex re;
		std::regex::flag_type flags = std::regex::ECMAScript;
		if (!settings.match_case) flags |= std::regex::icase;
		try { re = std::regex(settings.find, flags); }
		catch (std::regex_error const& e) { set_error(e.what()); return -1; }

		int replaced = 0;
		for (auto& cue : doc->file->Events) {
			auto matches = search_line(cue, settings, re);
			if (matches.empty()) continue;
			std::string value = apply_replacements(line_field(cue, settings.field), matches, settings.replace_with);
			set_line_field(cue, settings.field, value);
			replaced += static_cast<int>(matches.size());
		}
		if (replaced > 0) {
			// 替换成功才算一次提交（search_replace_engine.cpp:Commit(_("replace"))）
			doc->undo_stack.push_back(make_entry(*doc, "replace"));
			doc->coalescable = true;
			doc->redo_stack.clear();
			++doc->revision;
			int depth = std::max(doc->undo_depth, 2);
			while (static_cast<int>(doc->undo_stack.size()) > depth) doc->undo_stack.erase(doc->undo_stack.begin());
		}
		return replaced;
	} catch (std::exception const& e) {
		set_error(e.what());
		return -1;
	}
}

const char* aegisub_document_history_json(aegisub_document_t document, int32_t limit) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) { set_error("null document"); return nullptr; }
		std::string json = history_to_json(*doc, limit);
		char* buf = static_cast<char*>(malloc(json.size() + 1));
		memcpy(buf, json.c_str(), json.size() + 1);
		return buf;
	} catch (std::exception const& e) {
		set_error(e.what());
		return nullptr;
	}
}

int32_t aegisub_document_import_history_json(aegisub_document_t document, const char* history_json) {
	try {
		auto* doc = reinterpret_cast<AegisubDocument*>(document);
		if (!doc) { set_error("null document"); return -1; }
		if (!history_json) { set_error("null history"); return -1; }
		return import_history(*doc, history_json);
	} catch (std::exception const& e) {
		set_error(e.what());
		return -1;
	}
}

void aegisub_core_free(const void* memory) { free(const_cast<void*>(memory)); }

const char* aegisub_core_last_error(void) { return g_last_error.c_str(); }

} // extern "C"
