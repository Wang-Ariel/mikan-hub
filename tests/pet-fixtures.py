"""离线生成测试专用 ONNX 图和合成图片；不需要 onnx 编译包或生产权重。"""
from pathlib import Path
import struct
import sys

import numpy as np
from PIL import Image


# 只编码这两个静态图用到的 ONNX protobuf 字段（数字对应 onnx.proto）。
def varint(n):
    return bytes([n]) if n < 128 else bytes([128 | (n & 127)]) + varint(n >> 7)


def field(tag, value):
    if isinstance(value, int):
        return varint(tag << 3) + varint(value)
    if isinstance(value, str):
        value = value.encode()
    return varint(tag << 3 | 2) + varint(len(value)) + value


def value_info(name, dims):
    shape = b''.join(field(1, field(1, d)) for d in dims)
    tensor = field(1, 1) + field(2, shape)  # FLOAT, TensorShapeProto
    return field(1, name) + field(2, field(1, tensor))


def tensor(name, values, dtype=1):
    fmt = 'f' if dtype == 1 else 'q'  # FLOAT / INT64
    raw = struct.pack(f'<{len(values)}{fmt}', *values)
    return field(1, len(values)) + field(2, dtype) + field(8, name) + field(9, raw)


def node(op, inputs, output, **attributes):
    data = b''.join(field(1, name) for name in inputs) + field(2, output) + field(4, op)
    for name, value in attributes.items():
        if isinstance(value, int):
            attr = field(20, 2) + field(3, value)  # INT
        else:
            attr = field(20, 7) + b''.join(field(8, n) for n in value)  # INTS
        data += field(5, field(1, name) + attr)
    return data


def model(folder, source, target, nodes, constants=()):
    graph = field(2, 'fixture') + field(11, value_info(*source)) + field(12, value_info(*target))
    for item in [*nodes, node('Reshape', ['result', 'shape'], target[0])]:
        graph += field(1, item)
    for item in [*constants, tensor('shape', target[1], 7)]:
        graph += field(5, item)
    folder.mkdir(parents=True)
    # ModelProto: IR 8，标准算子集 13。
    (folder / 'model.onnx').write_bytes(field(1, 8) + field(8, field(2, 13)) + field(7, graph))


def generate(root):
    # 检测器按亮度计算置信度，纯黑图不出框；特征器将每个视角池化为 3×8×16。
    model(root / 'yolov10n/onnx', ('images', [1, 3, 640, 640]), ('boxes', [1, 1, 6]), [
        node('ReduceMean', ['images'], 'brightness', keepdims=0),
        node('Mul', ['brightness', 'mask'], 'score'),
        node('Add', ['score', 'box'], 'result'),
    ], [tensor('mask', [0, 0, 0, 0, 1, 0]), tensor('box', [0, 0, 640, 640, 0, 15])])
    model(root / 'dinov2-small/onnx', ('pixel_values', [2, 3, 224, 224]), ('last_hidden_state', [2, 1, 384]), [
        node('AveragePool', ['pixel_values'], 'result', kernel_shape=[28, 14], strides=[28, 14]),
    ])
    # 每类 12 个不同纹理的参考样本和一张接近中心但不重复的候选。
    rng = np.random.default_rng(41)
    for label, rgb in enumerate(([205, 80, 95], [65, 140, 205])):
        for i in range(13):
            noise = rng.normal(0, 32 if i < 12 else 5, (8, 16, 3))
            image = Image.fromarray(np.clip(noise + rgb, 0, 255).astype('uint8'))
            image.resize((224, 224), Image.Resampling.NEAREST).save(root / f'{label}-{i}.png')
    Image.new('RGB', (32, 32)).save(root / 'black.png')


if __name__ == '__main__':
    generate(Path(sys.argv[1]))
