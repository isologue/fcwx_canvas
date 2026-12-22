package service

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"

	"github.com/isologue/fcwx/server/internal/model"
)

func openUserModelTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "user-models.db")), &gorm.Config{})
	if err != nil {
		t.Fatalf("打开测试库失败: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("取测试库连接失败: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(
		&model.UserModelGroup{}, &model.UserModel{}, &model.UserModelCandidate{},
		&model.Channel{}, &model.ChannelCredential{}, &model.ChannelModel{},
	); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	return db
}

// 新建分组尚未保存（前端 draft- 分组）就点批量加模型时，后端不能“提示成功”却把模型挂到不存在的分组。
func TestSaveBatchRejectsMissingGroupWithoutCreatingModels(t *testing.T) {
	db := openUserModelTestDB(t)
	svc := NewUserModelService(db)
	created, err := svc.SaveBatch(UserModelBatchInput{
		GroupID: "draft-group-not-saved", CreditCost: 1, BillingMode: "per_call",
		Items: []UserModelBatchItem{{Name: "gpt-image-2", ChannelModelIDs: []string{"cm-1"}}},
	})
	if !errors.Is(err, ErrUserModelGroupNotFound) {
		t.Fatalf("批量添加到不存在的分组应返回 ErrUserModelGroupNotFound，实际 created=%d err=%v", created, err)
	}
	if created != 0 {
		t.Fatalf("被拒绝的批量添加不应创建模型，实际 created=%d", created)
	}
	var models int64
	if err := db.Model(&model.UserModel{}).Where("group_id = ?", "draft-group-not-saved").Count(&models).Error; err != nil {
		t.Fatalf("查询模型失败: %v", err)
	}
	if models != 0 {
		t.Fatalf("不存在的分组下不应残留模型，实际 %d 条", models)
	}
}

func TestSaveModelRejectsMissingGroup(t *testing.T) {
	db := openUserModelTestDB(t)
	svc := NewUserModelService(db)
	id, err := svc.SaveModel(UserModelInput{GroupID: "missing-group", Name: "gpt-image-2", CreditCost: 1, BillingMode: "per_call"})
	if !errors.Is(err, ErrUserModelGroupNotFound) || id != "" {
		t.Fatalf("保存模型到不存在的分组应被拒绝，实际 id=%q err=%v", id, err)
	}
	var models int64
	if err := db.Model(&model.UserModel{}).Count(&models).Error; err != nil {
		t.Fatalf("查询模型失败: %v", err)
	}
	if models != 0 {
		t.Fatalf("不存在的分组下不应残留模型，实际 %d 条", models)
	}
}
