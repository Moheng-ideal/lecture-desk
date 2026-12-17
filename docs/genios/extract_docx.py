# -*- coding: utf-8 -*-
"""Extract text (paragraphs + tables) from NK-GeniOS docx files into .txt files."""
import os, sys
from docx import Document

SRC = r"D:\download"
OUT = r"D:\Dsh_project\genios_docs\txt"
os.makedirs(OUT, exist_ok=True)

FILES = [
    "HiAgent帮助文档.docx",
    "NK-GeniOS平台介绍.docx",
    "NK-GeniOS资料库.docx",
    "NK-GeniOS产品功能培训.docx",
    "多Agent.docx",
    "复杂智能体编排.docx",
    "插件.docx",
    "工作流.docx",
    "管理智能体.docx",
    "获取智能体接入API、访问地址.docx",
    "高质量提示词的示例.docx",
    "在NK-GeniOS平台上搭建信息化服务助手.docx",
    "知识库.docx",
    "知识库构建注意事项.docx",
    "智能体发布到飞书配置流程.docx",
    "专业名词及概念解释.docx",
    "平台行为规范V1.2.docx",
    "认识智能体——从“黑箱”到“工具”.docx",
    "使用插件创建一个智能体.docx",
    "使用工作流创建一个智能体.docx",
    "使用提示词创建一个对话智能体.docx",
    "使用知识库创建一个智能体.docx",
    "数据库.docx",
    "数据源.docx",
    "提示词优化参考模板.docx",
    "团队空间.docx",
    "问答库.docx",
    "一句话创建智能体.docx",
    "在NK-GeniOS平台上搭建文献阅读助手.docx",
]

def block_text(doc):
    lines = []
    for para in doc.paragraphs:
        t = para.text.strip()
        if t:
            style = para.style.name if para.style else ""
            if style.startswith("Heading") or style.startswith("标题"):
                lines.append(f"\n## [{style}] {t}")
            else:
                lines.append(t)
    for tbl in doc.tables:
        lines.append("\n[表格]")
        for row in tbl.rows:
            cells = [c.text.strip().replace("\n", " ") for c in row.cells]
            lines.append(" | ".join(cells))
    return "\n".join(lines)

ok, missing = [], []
for name in FILES:
    path = os.path.join(SRC, name)
    if not os.path.exists(path):
        missing.append(name)
        continue
    try:
        doc = Document(path)
        text = block_text(doc)
        out = os.path.join(OUT, os.path.splitext(name)[0] + ".txt")
        with open(out, "w", encoding="utf-8") as f:
            f.write(text)
        ok.append((name, len(text)))
    except Exception as e:
        missing.append(f"{name} ERROR: {e}")

print("extracted:", len(ok))
for n, L in ok:
    print(f"  {n}: {L} chars")
if missing:
    print("problems:")
    for m in missing:
        print("  ", m)
