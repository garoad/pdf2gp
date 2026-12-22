# 파트보

PDF, MusicXML, Guitar Pro 악보의 여러 트랙을 하나의 Guitar Pro 8 `.gp` 파일로 저장하는 웹앱입니다. 브라우저에서 트랙을 선택하고 순서를 바꾸며, PDF에서 읽거나 직접 입력한 음표와 가사를 편집할 수 있습니다.

## 실행

Node.js 22.13 이상과 npm이 필요합니다. 프로젝트 폴더에서 실행합니다.

```sh
npm ci
npm start
```

브라우저에서 `http://127.0.0.1:3000`을 엽니다. 접속 주소와 포트는 `HOST`, `PORT` 환경 변수로 설정할 수 있습니다. 악보 파일과 가사는 실행 중인 Node 서버에서 처리됩니다.

## 변환

1. **악보 선택**에서 같은 곡과 편곡의 파일을 함께 엽니다. PDF, MusicXML (`.musicxml`, `.xml`, `.mxl`), Guitar Pro (`.gp`, `.gpx`, `.gp3`, `.gp4`, `.gp5`)를 섞어 올릴 수 있습니다. 파일당 최대 20 MB, PDF는 최대 60페이지입니다.
2. 각 파일에서 읽은 트랙을 확인합니다. 위·아래 버튼으로 순서를 바꾸고 제외할 트랙은 삭제합니다. MusicXML과 Guitar Pro 트랙은 원본의 악보 데이터에서 직접 읽으며 이 화면에서 이름을 바꿀 수 있습니다.
3. 곡 제목, 아티스트, 템포를 확인합니다. 원본 악보의 템포 변화를 사용하며, 템포 입력란을 수정하면 첫 템포를 바꿉니다. PDF와 직접 입력 파트에는 `{lyric:"우"}`로 음표별 가사를, `{chord:"C#m7"}`로 음표나 쉼표 위의 코드를 편집할 수 있습니다. 가사 입력란에 붙여 넣은 원문과 줄바꿈은 UTF-8로 저장합니다.
4. **Guitar Pro 다운로드**를 누릅니다.

각 파트의 첫 마디를 같은 위치로 맞춥니다. 마디 수가 다르면 짧은 파트 끝에 쉼표를 채웁니다. 박자표 또는 원본의 반복 구조가 충돌하면 해당 마디를 표시합니다. 앞부분에 쉬는 마디가 생략된 PDF나 직접 입력 파트에는 필요한 만큼 `R/1` 마디를 추가할 수 있습니다.

복잡한 벤드 또는 트레몰로 암 곡선을 `.gp`로 옮기면서 단순화한 경우, 파트에 해당 마디를 표시합니다.

읽은 음표를 수정할 때는 `C4/4`처럼 음이름 뒤에 음가를 붙입니다. 화음은 `[C4+E4]/4`, 쉼표는 `R/4`, 타브는 `1:0/4`로 입력합니다. 줄바꿈으로 마디를 나누고, 박자가 바뀌는 마디 앞에 `[3/4]`처럼 표시합니다. 화면 아래 **음표 입력 방법**에 예제가 있습니다.

벡터 인식은 Finale Maestro 계열 PDF 악보를 지원합니다. 기타 악보의 멜로디와 반복 구간이 일치하면, 인쇄된 보컬·드럼 반복을 자동으로 펼치며 두 번째 연주에 따로 적힌 가사와 드럼도 반영합니다. 타브 불일치, 음가 보정, 코드 위치 추정은 **검토할 마디**에서 원본 PDF의 첫 마디를 기준으로 표시합니다. 스캔 악보에서는 OCR의 판독 품질에 따라 원본과 대조해야 합니다.

## 스캔 악보

스캔본이나 기본 인식이 지원하지 않는 PDF를 읽으려면 OCR 모델을 한 번 설치합니다. 설치에는 약 190 MB의 다운로드가 필요합니다. 모델은 `.cache/ocr`에 저장되며 인식은 실행 중인 서버에서 이루어집니다.

```sh
npm run setup:ocr
```

악보 인식에 시간이 걸릴 수 있으며, 가사와 복잡한 연주 표기는 파트 편집기에서 확인합니다.

## 사용한 오픈소스

| 구성 요소 | 버전 | 용도 | 라이선스 | 소스 |
| --- | --- | --- | --- | --- |
| PDF.js (`pdfjs-dist`) | 6.5.438 | PDF의 글자와 벡터 정보 추출, 스캔 페이지 렌더링 | Apache-2.0 | [PDF.js](https://github.com/mozilla/pdf.js) |
| alphaTab (`@coderline/alphatab`) | 1.9.0 | MusicXML·Guitar Pro 읽기와 `.gp` 내보내기 | MPL-2.0 | [alphaTab](https://github.com/CoderLine/alphaTab) |
| fflate | 0.8.4 | `.mxl`과 `.gp`의 ZIP 압축 및 해제 | MIT | [fflate](https://github.com/101arrowz/fflate) |
| saxes | 6.0.0 | MusicXML과 Guitar Pro 내부 XML 읽기 | ISC | [saxes](https://github.com/lddubeau/saxes) |
| `@napi-rs/canvas` | 1.2.1 | Node.js에서 PDF 페이지를 이미지로 렌더링 | MIT | [Canvas](https://github.com/Brooooooklyn/canvas) |
| homr-web | 0.6.3 | 스캔한 오선보와 타브 인식 | AGPL-3.0-only | [homr-web](https://github.com/jymen/homr-web) |
| ONNX Runtime Web (`onnxruntime-web`) | 1.30.0 | 스캔 악보 인식 모델 추론 | MIT | [ONNX Runtime](https://github.com/microsoft/onnxruntime) |
| OpenCV.js (`@techstark/opencv-js`) | 4.12.0-release.1 | 스캔 이미지 전처리 | Apache-2.0 | [OpenCV.js](https://github.com/TechStark/opencv-js) |

스캔 악보 인식에는 homr의 ONNX 체크포인트와 homr-web의 타브 숫자 분류기를 사용합니다. 타브 숫자 분류기 가중치는 CC BY-SA 3.0이며, 모델별 출처와 라이선스는 homr-web의 NOTICE에 정리되어 있습니다. [homr 체크포인트](https://github.com/liebharc/homr/releases/tag/onnx_checkpoints) · [homr-web NOTICE](https://github.com/jymen/homr-web/blob/v0.6.3%2Bhomr0.7.0/NOTICE)
