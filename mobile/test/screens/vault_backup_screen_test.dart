import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import 'package:truthid_mobile/screens/vault_backup_screen.dart';
import 'package:truthid_mobile/services/vault_repository.dart';

import '../utils/l10n_test_app.dart';

// Repositório mockado, mesmo padrão de vault_profiles_screen_test.dart —
// VaultRepository faz I/O real de arquivo, que nunca resolve dentro da zona
// FakeAsync de um widget test.
//
// Os botões "Export backup"/"Import" chamam FilePicker.platform.saveFile()/
// pickFiles() diretamente (não injetado via construtor), que não tem
// implementação de plataforma registrada no ambiente de teste — por isso
// este arquivo testa só a lógica de validação de senha (habilita/desabilita
// botão) e a renderização inicial, sem de fato tocar nos botões que chamam
// o file_picker.
class MockVaultRepository extends Mock implements VaultRepository {}

void main() {
  late MockVaultRepository repo;

  setUpAll(() {
    registerFallbackValue(Uint8List(0));
  });

  setUp(() {
    repo = MockVaultRepository();
  });

  Widget buildScreen() => wrapForTest(VaultBackupScreen(repository: repo));

  // A tela usa um ListView (export + import numa coluna comprida) — o
  // conteúdo abaixo da dobra não é montado no viewport padrão de teste
  // (ListView virtualiza via sliver mesmo com uma lista fixa de children).
  // Aumenta a "tela" de teste pra caber tudo sem precisar rolar.
  Future<void> pumpScreen(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();
  }

  testWidgets('renderiza as seções de exportar e importar', (tester) async {
    await pumpScreen(tester);

    expect(find.text('Export'), findsOneWidget);
    // "Import" aparece 2x: o título da seção e o rótulo do botão de ação.
    expect(find.text('Import'), findsNWidgets(2));
    expect(find.text('Export backup'), findsOneWidget);
    expect(find.text('Choose .truthid-backup file'), findsOneWidget);
  });

  testWidgets('botão Export backup começa desabilitado (senhas vazias)', (tester) async {
    await pumpScreen(tester);

    final button = tester.widget<ElevatedButton>(
      find.widgetWithText(ElevatedButton, 'Export backup'),
    );
    expect(button.onPressed, isNull);
  });

  testWidgets('botão Export backup fica desabilitado quando as senhas não coincidem',
      (tester) async {
    await pumpScreen(tester);

    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), 'senha-123');
    await tester.enterText(fields.at(1), 'senha-456');
    await tester.pumpAndSettle();

    final button = tester.widget<ElevatedButton>(
      find.widgetWithText(ElevatedButton, 'Export backup'),
    );
    expect(button.onPressed, isNull);
  });

  testWidgets('botão Export backup fica habilitado quando as senhas coincidem',
      (tester) async {
    await pumpScreen(tester);

    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), 'senha-123');
    await tester.enterText(fields.at(1), 'senha-123');
    await tester.pumpAndSettle();

    final button = tester.widget<ElevatedButton>(
      find.widgetWithText(ElevatedButton, 'Export backup'),
    );
    expect(button.onPressed, isNotNull);
  });

  testWidgets('botão Import começa desabilitado (sem arquivo escolhido)', (tester) async {
    await pumpScreen(tester);

    final button = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, 'Import'),
    );
    expect(button.onPressed, isNull);
    verifyNever(() => repo.importBackup(any(), any()));
  });

  // P168: cartão do backup que não decifra. O repositório recusa sem gravar; a
  // tela pergunta antes de restaurar com número e CVV vazios.
  group('restore sem os cartões ilegíveis', () {
    const title = 'Restore without the card number and CVV?';

    setUp(() {
      when(() => repo.importBackup(any(), any(), blankUnreadableCards: false))
          .thenThrow(UnreadableBackupCardsException());
      when(() => repo.importBackup(any(), any(), blankUnreadableCards: true))
          .thenAnswer((_) async {});
    });

    Future<void> startImport(WidgetTester tester) async {
      await tester.tap(find.widgetWithText(OutlinedButton, 'Import'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(TextButton, 'Import'));
      await tester.pumpAndSettle();
    }

    Future<void> pickAndImport(WidgetTester tester) async {
      FilePicker.platform = _FakeFilePicker();
      await pumpScreen(tester);
      await tester.tap(find.text('Choose .truthid-backup file'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).at(2), 'senha-123');
      await tester.pumpAndSettle();
      await startImport(tester);
    }

    testWidgets('com o aceite, restaura e mostra sucesso', (tester) async {
      await pickAndImport(tester);
      expect(find.text(title), findsOneWidget);

      await tester
          .tap(find.widgetWithText(TextButton, 'Restore without them'));
      await tester.pumpAndSettle();

      verify(() => repo.importBackup(any(), 'senha-123',
          blankUnreadableCards: true)).called(1);
      expect(find.text('Backup imported ✓'), findsOneWidget);
    });

    testWidgets('cancelar não restaura, e a tentativa seguinte vai sem o aceite',
        (tester) async {
      await pickAndImport(tester);
      expect(find.text(title), findsOneWidget);

      await tester.tap(find.widgetWithText(TextButton, 'Cancel'));
      await tester.pumpAndSettle();

      expect(find.text(title), findsNothing);
      expect(find.text('Backup imported ✓'), findsNothing);
      expect(find.textContaining('UnreadableBackupCards'), findsNothing);

      await startImport(tester);
      expect(find.text(title), findsOneWidget);
      verifyNever(() => repo.importBackup(any(), any(),
          blankUnreadableCards: true));
    });
  });
}

class _FakeFilePicker extends FilePicker {
  @override
  Future<FilePickerResult?> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    bool allowCompression = false,
    int compressionQuality = 0,
    bool allowMultiple = false,
    bool withData = false,
    bool withReadStream = false,
    bool lockParentWindow = false,
    bool readSequential = false,
  }) async =>
      FilePickerResult([
        PlatformFile(
            name: 'vault.truthid-backup',
            size: 3,
            bytes: Uint8List.fromList([1, 2, 3])),
      ]);
}
