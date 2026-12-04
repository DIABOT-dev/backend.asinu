"""Rank eligible Asinu question sets with local multilingual embeddings."""

import argparse
import json
import os
import platform
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
REVISION = "e8f8c211226b894fcb81acc59f3b34ba3efd5f42"
DEFAULT_MODEL_DIR = Path.home() / ".cache/asinu/checkin-embedding" / REVISION
MODEL_FILE = (
    "model_qint8_arm64.onnx"
    if platform.machine().lower() in {"arm64", "aarch64"}
    else "model_quint8_avx2.onnx"
)


def download_model(directory):
    directory.mkdir(parents=True, exist_ok=True)
    for remote in ("tokenizer.json", f"onnx/{MODEL_FILE}"):
        target = directory / Path(remote).name
        if target.is_file():
            continue
        url = f"https://huggingface.co/{MODEL}/resolve/{REVISION}/{remote}"
        with NamedTemporaryFile(dir=directory, delete=False) as temporary:
            partial = Path(temporary.name)
            try:
                with urlopen(url, timeout=45) as response:
                    shutil.copyfileobj(response, temporary)
                temporary.close()
                os.replace(partial, target)
            finally:
                partial.unlink(missing_ok=True)


class QuestionSetRanker:
    def __init__(self, directory):
        self.tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=128)
        self.tokenizer.enable_padding(pad_id=self.tokenizer.token_to_id("<pad>"), pad_token="<pad>")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        self.model = ort.InferenceSession(str(directory / MODEL_FILE), options, providers=["CPUExecutionProvider"])
        self.input_names = {item.name for item in self.model.get_inputs()}

    def rank(self, query, candidates):
        batch = self.tokenizer.encode_batch([query, *candidates])
        inputs = {
            "input_ids": np.array([item.ids for item in batch], dtype=np.int64),
            "attention_mask": np.array([item.attention_mask for item in batch], dtype=np.int64),
            "token_type_ids": np.array([item.type_ids for item in batch], dtype=np.int64),
        }
        states = self.model.run(None, {key: value for key, value in inputs.items() if key in self.input_names})[0]
        mask = inputs["attention_mask"][..., None]
        # The model's sentence embedding is the mean of non-padding tokens.
        vectors = (states * mask).sum(axis=1) / np.maximum(mask.sum(axis=1), 1)
        norms = np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-9)
        vectors = vectors / norms
        scores = vectors[1:] @ vectors[0]
        return np.argsort(-scores, kind="stable").tolist()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        # Request text can contain private location notes.
        return

    def reply(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            self.reply(200, {"status": "ok", "model": MODEL})
        else:
            self.reply(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/rank":
            return self.reply(404, {"error": "not_found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 1 <= length <= 65536:
                return self.reply(400, {"error": "invalid_input"})
            payload = json.loads(self.rfile.read(length))
            query, candidates = payload["query"], payload["candidates"]
            if not (
                isinstance(query, str) and 0 < len(query) <= 600
                and isinstance(candidates, list) and 1 <= len(candidates) <= 8
                and all(isinstance(candidate, str) and 0 < len(candidate) <= 1200 for candidate in candidates)
            ):
                return self.reply(400, {"error": "invalid_input"})
        except (KeyError, TypeError, ValueError):
            return self.reply(400, {"error": "invalid_input"})
        try:
            order = self.server.ranker.rank(query, candidates)
        except Exception:
            return self.reply(503, {"error": "ranking_unavailable"})
        return self.reply(200, {"order": order})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, default=DEFAULT_MODEL_DIR)
    parser.add_argument("--download", action="store_true", help="Fetch pinned public model files and exit.")
    args = parser.parse_args()
    if args.download:
        download_model(args.model_dir)
        return
    ranker = QuestionSetRanker(args.model_dir)
    with ThreadingHTTPServer(("127.0.0.1", 3312), Handler) as server:
        server.ranker = ranker
        print("Asinu check-in embedding service listening on 127.0.0.1:3312", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
