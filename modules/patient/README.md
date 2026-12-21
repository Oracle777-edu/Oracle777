# MediLingua ML-058 patient module

Отдельный лениво загружаемый 3D-модуль для Clinical Patient Lab. Он монтируется только в самостоятельном разделе patient3d; USMLE и FSP не содержат этот модуль или эти кейсы. Главный React-бандл не импортирует Three.js или модель.

## Файлы

- `index.html` — самодостаточный iframe-модуль с запасным экраном.
- `vendor/patient-viewer.js` — локальный Three.js r170, GLTFLoader, OrbitControls и MeshoptDecoder.
- `vendor/patient-model.js` — оптимизированный GLB ML-058 в base64 для hardware WebGL. Байты встроены намеренно: iframe работает с `sandbox="allow-scripts"` без `allow-same-origin`, поэтому обычный `fetch` локального GLB в таком iframe может быть заблокирован.
- `vendor/patient-model-lite.js` — лёгкая копия того же ML-058 для software WebGL; скелет и facial morph targets сохранены.
- `medilingua_patient.manifest.json` — метаданные оптимизированной копии.
- `medilingua_patient.lite.manifest.json` — метаданные лёгкой копии для software WebGL.
- `LICENSE_medilingua_patient.txt` и `CC0-1.0.txt` — лицензии и Credits исходного Character package.
- `vendor/LICENSE` — лицензия Three.js.

Исходный GLB и оптимизированная копия сохранены вне production-пакета в `assets/models/`. Оптимизация уменьшила файл с **6 729 536 до 1 038 448 байт**: текстуры до 256 px, WebP quality 82 и Meshopt high. Геометрия, скелет и шесть facial morph targets сохранены.

## Протокол с родительским приложением

Модуль отправляет `{ type: 'ready' }` после декодирования модели и `{ type: 'error', value }` при ошибке. Родитель отправляет уже существующие команды `ModuleFrame`:

```js
{ type: 'setEmotion', value: 'neutral' } // neutral | worried | pain | irritated | relieved
{ type: 'mouth', value: 0.65 }          // 0…1
{ type: 'gesture', value: 'nod' }       // nod | shake_head | hand_to_chest | hand_to_abdomen | hand_to_head | hand_to_throat | hand_to_back
{ type: 'setCharacter', value: 'ML-058' }
{ type: 'reset' }
```

Модель одна: вымышленный ML-058. Другие варианты персонажей не загружаются. Родитель передаёт только состояние сценария (эмоцию, рот и жест); модуль не получает жалобы, диагнозы, назначения или audio-тексты, не записывает аудио и не обращается к внешним сервисам. Вращение и масштаб выполняются локальными `OrbitControls`; при недоступности WebGL или декодирования показывается запасной портрет. На software WebGL используется лёгкая копия и перерисовка только при изменении состояния, чтобы не блокировать клинический интерфейс.

Исходник рендерера находится в `module-src/patient/`; команда сборки описана в его README.
