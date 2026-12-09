# Third-Party Notices and Model Attributions

This repository (`Wang060919/agentland`) is licensed under the MIT License (see [LICENSE](LICENSE)), except where third-party components or model weights carry their own terms below.

## 1. Pose Coach & RTMO-s Weights (`third_party/lian-le-ma/` & `cloud/examples/pose-coach/`)

- **RTMO-s Keypoint Detection Model (`rtmo-s_8xb32-600e_body7-640x640-dac2bf74_20231211.onnx`)**:
  - Upstream repository is [OpenMMLab MMPose](https://github.com/open-mmlab/mmpose).
  - Apache License 2.0 is available in the bundled [third_party/lian-le-ma/LICENSE-APACHE-2.0.txt](third_party/lian-le-ma/LICENSE-APACHE-2.0.txt) and the [upstream MMPose license](https://github.com/open-mmlab/mmpose/blob/main/LICENSE).
- **ST-GCN Pose Classification & Training Code (`third_party/lian-le-ma/src/`, `.pth` checkpoints)**:
  - [Enterprise Pose Coach](https://github.com/leafjava/enterprise-pose-coach) is our team's upstream training repository and has no standalone `LICENSE` file on GitHub. The Model Cloud's Pose Coach example bundles this code and the checkpoints (`cloud/examples/pose-coach/agentland-model.json`).
  - As the original authors, we explicitly release and redistribute the ST-GCN source code and bundled `.pth` checkpoints in this repository under the MIT License in [LICENSE](LICENSE).
